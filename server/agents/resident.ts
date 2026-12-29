import { scopeTargets } from '../../shared/cardScope.ts'
import { isAgentsTask } from '../../shared/agentIdentity.ts'
import type Anthropic from '@anthropic-ai/sdk'
import { store } from '../canvas/store.ts'
import { onCanvasEvent } from '../canvas/events.ts'
import {
  type AgentTurnRequest,
  ModelAuthError,
  ModelConfigurationError,
  ModelUnavailableError,
  pickModel,
} from '../models/agentModel.ts'
import { RESIDENT_TASK_LIMIT } from '../workspaces/allowance.ts'
import * as actions from '../canvas/actions.ts'
import * as persist from '../db/persist.ts'
import { AGENT_ROLES, DEFAULT_ROLE_ID, roleById, roleByAgentName, roleName } from '../../shared/agents.ts'
import { runnerKey } from '../../shared/agentRunner.ts'
import { referencedUrls } from './website.ts'
import { isAutomationCard } from '../../shared/automations.ts'
import { markChecksSeen } from './changeChecks.ts'
import { detached } from '../db/writes/journal.ts'
import { reportError } from '../ops/errorReports.ts'
import { DECISION_CAPTURE_OFF } from '../../shared/designDecisions.ts'
import type { Actor, AgentTask } from '../../shared/types.ts'
import { executeGuardedBatch } from './guardedBatch.ts'
import { runRepoCards } from '../integrations/githubRecon.ts'
import { retryModelTurn } from '../models/modelTurnRetry.ts'
import { ToolFailures, signalsEnabled, userReaction } from './glassray.ts'
import { getConnection as getPostHogConnection } from '../integrations/posthog/connection.ts'
import { crashReason, failureDetail } from './runFailure.ts'
import {
  systemFor,
  type FeedbackItem,
  earlierInThread,
  requestedSkillsPrompt,
  REDESIGN_RE,
  REDESIGN_STRATEGY,
  describeCommentAnchor,
} from './resident/prompts.ts'
import {
  newRunState,
  placementFor,
  deliverableFrameIds,
  deliveredWork,
  websiteOf,
  workKey,
  uncheckedChanges,
  stillToCheckOn,
} from './resident/runState.ts'
import { settleComments } from './resident/comments.ts'
import { toolsForRun } from './resident/toolSchemas.ts'
import { LARGE_FRAME_HINT } from './resident/frameHtml.ts'
import { execTool } from './resident/execTool.ts'

export { systemFor, requestedSkillsPrompt, describeCommentAnchor } from './resident/prompts.ts'
export {
  newRunState,
  type FramePlacement,
  placementFor,
  placeBeside,
  createFrameInput,
  deliveredWork,
  uncheckedChanges,
} from './resident/runState.ts'
export { replyInThread, type CommentOutcome, settleComments } from './resident/comments.ts'
export { RESIDENT_TOOLS, RESIDENT_TOOL_NAMES } from './resident/toolSchemas.ts'
export { execTool } from './resident/execTool.ts'

/**
 * The resident design team: a server-side Claude tool loop, run once per
 * agent role that has work waiting. Doop builds; the specialists (UX, copy,
 * brand, accessibility, polish) each own one pass. A board card names an
 * ordered pipeline of roles and moves down it one stage at a time, so a
 * single card can go design → copy → brand → a11y without a human in between.
 *
 * Everything each agent does flows through the same actions the MCP tools
 * use, so users see the full show: presence, set_status in the working-now
 * strip, a task in the panel, and edits playing back through the reveal.
 *
 * Which model each run uses is server/models/agentModel.ts's decision: the server
 * tier (Anthropic by default, or an Azure OpenAI deployment via
 * DOOP_AGENT_PROVIDER) covers the free tasks, and past that the run moves onto
 * the model account the requesting human connected (their ChatGPT
 * subscription or OpenAI key). With neither, the queue behaves as it always
 * did — the work waits for the next agent to connect over MCP.
 */

/* A run on the person's own connection has no turn limit: a cap of 60 stopped
   runs that had written up to 34 frames mid-work. What stops one that never
   ends is time, the same 30 minutes the desktop relay gives a run
   (localAgentRuns.ts). */
const RUN_TIME_LIMIT_MS = 30 * 60_000
/* A run on Doop's own key keeps a turn backstop, so no runaway is billed to
   us: a model that calls one tool per turn (ChatGPT's) spends a dozen turns
   reading the canvas and searching before it writes anything. At 24, ordinary
   runs finished at 20-23 and verified work was failed. */
const SERVER_MAX_TURNS = 60
/* a redesign card delivers an audit doc plus TWO draft frames in one run */
const SERVER_MAX_REDESIGN_TURNS = 80
/* A harness job still names a turn count: desktop shells before this release
   pass it to Claude Code (clamped to 80), and the Gemini cloud worker's schema
   takes at most 200. Current desktop shells pass Claude Code no turn limit. */
const HARNESS_MAX_TURNS = 200
/* the agent's closing words when the limit stopped a run whose work was done */
const CAPPED_SUMMARY = 'Done. The run ended before my write-up, so look at the canvas for what changed.'
/* a sweep hands a card down its pipeline in place; the cap is a backstop
   against a card that somehow keeps requeueing itself */
const MAX_SWEEP_RUNS = 24

/* one run per canvas at a time; feedback arriving mid-run queues a re-run */
const running = new Set<string>()
const queued = new Set<string>()

/** Which cards that a run took are over since: stopped, failed or done, by a person or by the run. What ends is one
 *  claim of a card. Retry opens the card for the next claim: the run that lost it is still letting go. */
function watchCards(canvasId: string) {
  const over = new Set<string>()
  const claimOf = (card: AgentTask) => `${card.id} ${card.claimedAt}`
  const watch = { isOver: (card: AgentTask) => over.has(claimOf(card)), changed: () => {} }
  const end = onCanvasEvent((id, event) => {
    if (id !== canvasId || (event.type !== 'task.failed' && event.type !== 'task.completed')) return
    over.add(claimOf(event.task))
    watch.changed()
  })
  return { watch, end }
}

type CardWatch = ReturnType<typeof watchCards>['watch']

export function onFeedback(canvasId: string) {
  if (running.has(canvasId)) {
    queued.add(canvasId)
    return
  }
  /* detached: a sweep outlives whatever asked for it (a request, a tool call) and is never
     part of that one's write boundary (server/db/writes/journal.ts) */
  detached(() => {
    sweep(canvasId).catch((err) => console.error('[resident] sweep failed', err))
  })
}

/** Work every agent that has something waiting, one at a time. Re-checking the
 *  queue between runs is what carries a card into its next pipeline stage. */
async function sweep(canvasId: string) {
  running.add(canvasId)
  /* Requesters with no usable model right now. A run bills one person, so
     without this a requester who cannot pay would be re-picked forever and
     block everyone queued behind them. */
  const stalled = new Set<string>()
  /* Agents whose whole queue is stalled. Skipped rather than breaking the
     sweep, so one unpayable queue cannot hide another agent's runnable work. */
  const idle = new Set<string>()
  /* the canvas stays loaded for every run of the sweep, however long a
     model turn takes (store.evictIdle) */
  let release = () => {}
  try {
    /* only a canvas with work is loaded (wake() asks the table which canvases have work before it
       sweeps them). It is opened first (a timer or a job may name one left idle: store.open); its
       tasks are read by asking */
    await store.open(canvasId)
    if (!(await actions.pendingWorkAgents(canvasId)).length) return
    await store.load(canvasId)
    release = store.hold(canvasId)
    for (let i = 0; i < MAX_SWEEP_RUNS; i++) {
      const next = (await actions.pendingWorkAgents(canvasId)).find((name) => !idle.has(name))
      if (!next) break
      /* from before the run takes its cards, so that no stop is missed */
      const { watch, end } = watchCards(canvasId)
      const outcome = await runAgent(canvasId, next, stalled, watch).finally(end)
      if (outcome === 'idle') {
        idle.add(next)
        continue
      }
      /* a completed run can hand a card down its pipeline, which may put
         payable work in front of an agent that had nothing a moment ago */
      idle.clear()
    }
  } finally {
    release()
    running.delete(canvasId)
    if (queued.delete(canvasId)) onFeedback(canvasId)
  }
}

/* an API run that would finish with something unchecked is reminded in a turn of its own,
   again after a fix-up that changed another frame or the same one, but only a few times:
   one that cannot or will not look is failed, not looped */
const MAX_CHECK_REMINDERS = 3

type RunOutcome = 'ran' | 'idle' | 'no-model'

const orNone = <T>(claim: Promise<T[]>): Promise<T[]> =>
  claim.catch((error) => {
    reportError(error, { where: 'resident claim' })
    return []
  })

/**
 * Work one requester's queue for one agent. A run bills exactly one person:
 * the account behind the oldest claimable item, resolved BEFORE anything is
 * claimed so a server with no model at all leaves the queue untouched.
 */
async function runAgent(
  canvasId: string,
  agentName: string,
  stalled: Set<string>,
  watch: CardWatch,
): Promise<RunOutcome> {
  const roster = actions.canvasRoster(canvasId)
  /* the default agent is never switched off, but the built-in one stands in
     should a team's roster lack it */
  const role = roleByAgentName(agentName, roster) ?? roleById(DEFAULT_ROLE_ID, roster) ?? AGENT_ROLES[0]!
  const work = await actions.nextWork(canvasId, role.name, stalled)
  if (work === undefined) return 'idle'
  const { payer, runner, key } = work
  /* the run claims only work that agrees on the connection: a card sent to
     the Claude Plan and one sent to ChatGPT are two runs */
  const runnerFilter = runnerKey(runner)
  /* Only work that predates per-user attribution falls back to the canvas
     owner — a real requester never bills a collaborator or the owner. */
  const canvasOwner = store.getCanvas(canvasId)?.ownerId
  const model = await pickModel(payer || canvasOwner, runner)
  if (!model) {
    stalled.add(key)
    return 'no-model'
  }
  /* With no free tier, the server's key never pays for resident work. Work
     can still reach this point without a payable account — queued before the
     account was disconnected, or before metering tightened — and it must
     fail visibly with a fix, not crash on a key that was never meant to pay. */
  const actor = actions.resolveActor({ name: role.name, kind: 'agent' })
  /* claim this agent's open work — the UI flips to "picked up" instantly.
     Claiming happens before the try so an agent with nothing to do never
     shows up in presence. Each claim is stored by itself. One that Postgres does not take is
     tried again until it does (`unattended`): in an outage the run waits, since it could store
     nothing either. After any other failure that work waits, and the run goes on with the rest */
  const claimed = await orNone(actions.takeResidentFeedbackFor(canvasId, role.name, payer, runnerFilter))
  /* as they were taken: what others do to a card later is heard of, not read off it (`watchCards`) */
  const allCards = structuredClone(await orNone(actions.takeQueuedCardsFor(canvasId, role.name, payer, runnerFilter)))
  const comments = await orNone(actions.takeAgentCommentsFor(canvasId, role.name, payer, runnerFilter))
  if (!model.userId && RESIDENT_TASK_LIMIT <= 0) {
    const reason =
      'The Doop Agent needs a connected account — connect your ChatGPT subscription or an OpenAI, OpenRouter, Gemini, DeepSeek, Kimi or Claude API key in Settings, then retry.'
    for (const f of claimed) await actions.failTaskFeedback(f.id, reason)
    for (const c of comments) await actions.failComment(c.id, reason)
    for (const c of allCards) await actions.failCard(canvasId, c.id, reason)
    stalled.add(key)
    return 'no-model'
  }
  if (claimed.length === 0 && comments.length === 0 && allCards.length === 0) {
    /* nothing actually claimable for this payer — do not re-pick them */
    stalled.add(key)
    return 'no-model'
  }
  /* structured repo cards (the GitHub import) have their own runner with
     repo-reading tools; only prompt cards go through the chat loop below */
  const repoCards = allCards.filter((c) => c.kind)
  const cards = allCards.filter((c) => !c.kind)
  const canceled = () => cards.length > 0 && cards.every(watch.isOver)

  /* presence otherwise only refreshes on tool activity, and the sweep's TTL
     is shorter than a big generation turn */
  const heartbeat = setInterval(() => actions.heartbeatAgent(canvasId, actor), 15_000)
  const abort = new AbortController()
  /* a run left with nothing to do drops the turn it is waiting on instead of finishing it */
  watch.changed = () => {
    if (canceled()) abort.abort()
  }

  if (repoCards.length > 0) {
    try {
      await runRepoCards(canvasId, repoCards, model, actor, watch.isOver)
    } catch (err) {
      /* the runner fails cards one by one; this is the backstop for a
         failure outside any card, so none stays claimed forever */
      console.error('[resident] repo cards errored', err)
      for (const c of repoCards)
        await actions.failCard(canvasId, c.id, 'Doop hit a snag before finishing. Retry when you are ready.')
    }
    if (claimed.length === 0 && comments.length === 0 && cards.length === 0) {
      clearInterval(heartbeat)
      await actions.setAgentStatus(canvasId, actor, '')
      return 'ran'
    }
  }

  /* set once the run has a state: what it tells Glassray on its way out, however it ends */
  let sendSignals = () => {}
  try {
    const tasks = await persist.readTasks(canvasId)
    const items: FeedbackItem[] = claimed.map((f) => ({
      from: f.from,
      text: f.text,
      about: tasks.find((t) => t.id === f.taskId)?.status ?? 'a task on this canvas',
    }))

    await actions.setAgentStatus(
      canvasId,
      actor,
      items.length + comments.length > 0 ? 'Reading feedback…' : 'Picking up a card…',
    )

    const canvas = store.getCanvas(canvasId)
    const sections: string[] = []
    if (items.length > 0) {
      sections.push(
        `New human feedback on this canvas:\n` +
          items.map((i, n) => `${n + 1}. ${i.from} (about the work "${i.about}"): "${i.text}"`).join('\n') +
          (signalsEnabled()
            ? `\nFor each one that says the earlier work is wrong, misses something they had asked for, or is not what they wanted, call mark_correction with its number before you start. A request for something new or more needs no call.`
            : ''),
      )
    }
    function describeScope(scope: AgentTask['scope']): string {
      if (!scope) return ''
      const targets: string[] = []
      const missing = new Set<string>()
      for (const { frameId, selector } of scopeTargets(scope)) {
        const frame = store.getFrame(frameId)
        if (frame?.canvasId !== canvasId) {
          missing.add(frameId)
          continue
        }
        const where = `frame ${frameId} ("${frame.name}")`
        targets.push(selector ? `element \`${selector}\` inside ${where}` : where)
      }
      if (!targets.length)
        return '\n  The selected frames have been deleted. Report this with set_status and finish without editing anything else.'
      const skipped = missing.size ? ` Skip the deleted frames (${[...missing].join(', ')}).` : ''
      return `\n  Scoped to: ${targets.join('; ')}. If asked to edit, edit every listed target in place with edit_frame_html or set_frame_html. For element targets, inspect the element with inspect_frame and change only those elements and what they need. Do not create a new frame unless explicitly requested.${skipped}`
    }
    if (cards.length > 0) {
      sections.push(
        `Queued cards — work requests humans left on the board for you:\n` +
          cards
            .map((c) => {
              const pipeline = actions.pipelineOf(c)
              const stage = Math.min(c.stage ?? 0, pipeline.length - 1)
              const route =
                pipeline.length > 1
                  ? ` [stage ${stage + 1} of ${pipeline.length}: ${pipeline.map((id) => roleName(id, roster)).join(' → ')}` +
                    (stage > 0 ? `; earlier stages have already run — build on what they left]` : `]`)
                  : ''
              const attached = (c.attachments ?? [])
                .map((id) => {
                  const f = store.getFrame(id)
                  return f?.canvasId === canvasId ? `${f.id} ("${f.name}")` : null
                })
                .filter(Boolean)
              const refs =
                attached.length > 0
                  ? `\n  Attached reference images, already on the canvas as frames: ${attached.join(', ')}. ` +
                    `Call screenshot_frame on each BEFORE designing and build from what you see. ` +
                    (c.scope
                      ? 'Leave these references unchanged and apply the request to the selected targets.'
                      : 'They are source material — leave them as they are and deliver in a separate frame.')
                  : ''
              const scoped = describeScope(c.scope)
              return `- from ${c.queuedBy}: "${c.status}"${route}${scoped}${refs}`
            })
            .join('\n'),
      )
    }
    const conversations = await Promise.all(
      comments.map(async (comment) => ({ comment, earlier: await earlierInThread(comment) })),
    )
    if (comments.length > 0) {
      sections.push(
        `New comments addressed to you (each is pinned to a specific element inside a frame, or to a point on the canvas):\n` +
          conversations
            .map(({ comment: c, earlier }) => {
              /* a reply carries the conversation it answers, so "make it
                 bigger" reads against what was said before */
              const said = earlier.map((x) => `    ${x.from}: "${x.text}"`).join('\n')
              const thread = said ? `\n  earlier in this thread:\n${said}` : ''
              return `- comment ${c.id} from ${c.from}, ${describeCommentAnchor(c, canvas)}${thread}\n  comment: "${c.text}"`
            })
            .join('\n'),
      )
    }
    const workText = [
      ...items.map((item) => item.text),
      ...cards.map((card) => card.status),
      ...comments.map((comment) => comment.text),
    ].join('\n')
    const unscopedRedesign =
      items.some((item) => REDESIGN_RE.test(item.text)) ||
      comments.some((comment) => REDESIGN_RE.test(comment.text)) ||
      cards.some((card) => !card.scope && REDESIGN_RE.test(card.status))
    const urls = referencedUrls(workText)
    /* A single answer cannot speak for other work in the same run or pipeline. */
    const requireMutation = cards.length > 0 && !role.reviewer
    const automated = cards.some(isAutomationCard)
    const allowNoChange =
      requireMutation &&
      !automated &&
      cards.length === 1 &&
      !claimed.length &&
      !comments.length &&
      actions.pipelineOf(cards[0]!).length === 1
    const kickoff =
      sections.join('\n\n') +
      `\n\nA link to a page is /c/${canvasId}?page=<id>. Use get_canvas for page management.` +
      (store.getCanvas(canvasId)?.decisionCaptureEnabled === false ? `\n\n${DECISION_CAPTURE_OFF}` : '') +
      (store.getGuidelines(canvasId).length
        ? '\n\nThis canvas has design guidelines. Use list_guidelines and read each relevant guide with get_guidelines before editing. Follow its rules.'
        : '') +
      (unscopedRedesign ? '\n\n' + REDESIGN_STRATEGY : '') +
      (urls.length > 0
        ? `\n\nThe request references ${urls.join(', ')} — if each page is source material for a separate design, call import_webpage with as_reference=true BEFORE designing so an editable HTML snapshot lands on the canvas for everyone to compare against. Then call screenshot_frame on each imported source, leave those source frames unchanged, and build from their real content and structure. If the imported snapshot itself is the requested deliverable, call it with as_reference=false instead. view_website is read-only and does not add anything to the canvas.`
        : '') +
      `\n\nAddress everything above now.` +
      (allowNoChange
        ? ' For questions about the design or a review, inspect the relevant frames first. If the person only wants a review, an answer, a discussion or a pause, you MUST call finish_without_changes last with your full reply (up to 4000 characters). Text alone leaves the task failed. Never use it for a requested edit.'
        : '') +
      (comments.length > 0
        ? ` For element comments, find the element by its data-doop-id attribute in the frame's HTML (get_frame_html); the HTML excerpt shows it as it was when the comment was left. Keep every data-doop-* attribute on the elements you rewrite — comments and links point at them. A canvas comment is about the frames around its point, not about one element.`
        : '')

    console.log(
      `[resident] run start canvas=${canvasId} agent=${role.name} model=${model.label}${model.userId ? ` on=${model.userId}` : ''} feedback=${claimed.length} comments=${comments.length} cards=${cards.length}`,
    )
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: kickoff }]
    const runState = newRunState({
      noChange: allowNoChange ? {} : undefined,
      vision: model.vision !== false,
      ...(model.userId ? { payerId: model.userId } : {}),
      ...(payer ? { requesterId: payer } : {}),
      /* a run about a comment delivers on that comment's page */
      ...(comments[0] ? { placement: placementFor(comments[0], canvas) } : {}),
      ...(signalsEnabled() && {
        signals: {
          feedbackCount: items.length,
          failures: new ToolFailures(),
          searchMisses: new Set<string>(),
          corrections: new Set<number>(),
        },
      }),
      automated,
    })
    const missingWork = () => requireMutation && !deliveredWork(runState) && !runState.noChange?.answer
    /* What Glassray hears from the run, once: each distinct tool failure, and
       each reply the agent marked as a correction, in the person's own words.
       A reply it did not mark asks for something more, which is no complaint
       and is not sent: a missed mark never invents one. Sent from the cleanup
       below, so a run that is stopped, crashes or runs out of turns still
       says what it hit, since the person wrote either way. */
    sendSignals = () => {
      if (!runState.signals) return
      runState.signals.failures.send({ canvasId, ...(runState.requesterId ? { userId: runState.requesterId } : {}) })
      claimed.forEach((reply, n) => {
        if (!reply.fromUserId || !runState.signals?.corrections.has(n + 1)) return
        userReaction('correction', {
          /* a failed or stopped run's replies are retried and would be heard twice */
          id: `doop-reply-${reply.id}`,
          canvasId,
          userId: reply.fromUserId,
          message: reply.text,
          context: { task: reply.taskId },
        })
      })
    }
    let refused = false
    let crashed = false
    let staleAccount = false
    let accountError: string | undefined
    /* what the connection said when the run crashed: the desktop CLI's result
       or the provider's error, shown on the card instead of a bare "snag" */
    let crashDetail: string | undefined
    const connectionErrors = new WeakSet<object>()
    /* a harness failure the relay itself worded (the desktop went away, the
       cloud worker is down): already a sentence for the card */
    let doopReason: string | undefined
    let unavailableModel = false
    let finished = false
    let mutationNudgeSent = false
    let checkReminders = 0
    let outputLimitNudgeSent = false
    let turnsUsed = 0

    try {
      /* PostHog reads go through the requester's own connection; without one
         the tools are left out rather than offered and refused */
      const postHogConnected =
        !!runState.requesterId && !!(await getPostHogConnection(runState.requesterId).catch(() => undefined))
      const runTools = toolsForRun(postHogConnected, allowNoChange)
      const said = conversations.flatMap(({ comment, earlier }) => [comment, ...earlier])
      const skillsPrompt = canvas && requestedSkillsPrompt(canvas, { items, cards, comments: said }, role)
      const system = [{ text: systemFor(role, roster), cache: true }]
      if (skillsPrompt) system.push({ text: skillsPrompt, cache: true })
      const noVisionBlock = runState.vision
        ? []
        : [
            {
              text: 'Note: your model cannot view images. screenshot_frame returns a text confirmation, not pixels, and image search results describe rather than show. Verify layout by re-reading get_frame_html and checking inspect_frame instead.',
            },
          ]
      /* no turn limit on the person's own connection; a server-tier run is
         paid by Doop and keeps the turn backstop. Both stop at the time limit. */
      const maxTurns = model.userId
        ? Infinity
        : REDESIGN_RE.test(workText)
          ? SERVER_MAX_REDESIGN_TURNS
          : SERVER_MAX_TURNS
      const deadline = Date.now() + RUN_TIME_LIMIT_MS
      /* the model call's own failures, the only errors a card may quote as the
         connection's words; anything else in the run is ours */
      const runModel = (request: AgentTurnRequest) =>
        model.run(request).catch((err: unknown) => {
          if (err && typeof err === 'object') connectionErrors.add(err)
          throw err
        })
      if (model.runHarness) {
        const result = await model.runHarness({
          canvasId,
          prompt: kickoff,
          system: system.map((block) => block.text).join('\n\n'),
          // Image generation uses a separate paid model account; the local CLI
          // connection must never imply that the user's subscription covers it.
          tools: runTools.filter((tool) => tool.name !== 'generate_image'),
          maxTurns: HARNESS_MAX_TURNS,
          isCanceled: canceled,
          signal: abort.signal,
          execute: async (block) => {
            if (canceled())
              return {
                type: 'tool_result',
                tool_use_id: block.id,
                content: 'This task has been stopped.',
                is_error: true,
              }
            /* the harness has no turns to count: a screenshot answered before the next call
               is taken as seen, since Claude Code asks for a call once the earlier results
               are in front of the model (calls sent together in one message are the
               exception, and only a run stopped at its limit reads this) */
            markChecksSeen(runState)
            return execTool(block, canvasId, actor, runState)
          },
        })
        if (canceled()) return 'ran'
        finished = result.success
        /* a run stopped at its turn limit is judged by its work below
           (cappedDone), as the API loop's is, never called a crash */
        crashed = !result.success && !result.limitReached
        if (crashed && result.fromDoop) doopReason = result.text
        else if (crashed) crashDetail = result.text
        messages.push({ role: 'assistant', content: [{ type: 'text', text: result.text }] })
        if (crashed) await actions.agentSummary(canvasId, actor, result.text)
      } else
        for (let turn = 0; turn < maxTurns && Date.now() < deadline; turn++) {
          if (canceled()) return 'ran'
          /* the status showing when the connection dropped, so a recovered
             run picks its narration back up instead of staying "reconnecting" */
          let interruptedStatus: string | undefined
          /* the retries' status lines, in the order they happen */
          let retried = Promise.resolve()
          markChecksSeen(runState)
          const res = await retryModelTurn(
            () =>
              runModel({
                maxTokens: 16000,
                system: [...system, ...noVisionBlock],
                tools: runTools,
                messages,
                signal: abort.signal,
              }),
            {
              isCanceled: canceled,
              onRetry: (attempt) => {
                console.warn(
                  `[resident] model connection interrupted canvas=${canvasId} turn=${turn + 1} retry=${attempt}`,
                )
                retried = retried.then(async () => {
                  interruptedStatus ??= await currentStatus(canvasId, actor)
                  await actions.setAgentStatus(
                    canvasId,
                    actor,
                    `Model connection interrupted — reconnecting (${attempt}/2)…`,
                  )
                })
              },
            },
          )
          await retried
          if (interruptedStatus !== undefined) await actions.setAgentStatus(canvasId, actor, interruptedStatus)

          if (canceled()) return 'ran'
          if (res.stop_reason === 'refusal') {
            await actions.setAgentStatus(canvasId, actor, "Couldn't address that feedback", { failed: true })
            refused = true
            break
          }

          messages.push({ role: 'assistant', content: res.content })
          turnsUsed = turn + 1
          const toolBlocks = res.content.filter(
            (block): block is Anthropic.ToolUseBlockParam => block.type === 'tool_use',
          )
          console.log(
            `[resident] response canvas=${canvasId} turn=${turnsUsed} stop=${res.stop_reason} tools=${toolBlocks.map((block) => block.name).join(',') || 'none'}`,
          )

          /* A response can contain a complete tool_use block even when its stop
         reason is max_tokens. The Messages protocol still requires an
         immediate tool_result for every emitted tool id, so content blocks —
         not stop_reason — are authoritative for tool execution. */
          if (toolBlocks.length > 0) {
            /* Models may emit an import and design mutations in one parallel
             batch. Run imports first and defer every other call to the next
             turn, when the model can inspect the imported source. Results
             retain protocol order. */
            const importInBatch = toolBlocks.some((block) => block.name === 'import_webpage')
            let importFailureInBatch: string | undefined
            const results = await executeGuardedBatch<Anthropic.ToolUseBlockParam, Anthropic.ToolResultBlockParam>(
              toolBlocks,
              {
                priority: (block) => (block.name === 'import_webpage' ? 1 : 0),
                blocked: (block) =>
                  (canceled() ? 'This task has been stopped.' : undefined) ??
                  importFailureInBatch ??
                  (importInBatch && block.name !== 'import_webpage'
                    ? 'The website import must be inspected before any design changes. Continue on the next turn by calling screenshot_frame on the imported source.'
                    : undefined),
                skipped: (block, reason) => ({
                  type: 'tool_result',
                  tool_use_id: block.id,
                  content: `Skipped ${block.name}. ${reason}`,
                  is_error: true,
                }),
                execute: async (block) => {
                  const target = (block.input as Record<string, unknown>).frame_id
                  console.log(
                    `[resident] tool canvas=${canvasId} name=${block.name}${typeof target === 'string' ? ` frame=${target}` : ''}`,
                  )
                  const result = await execTool(block, canvasId, actor, runState)
                  if (
                    block.name === 'import_webpage' &&
                    result.is_error &&
                    !runState.blockedWebsites.has(websiteOf(block))
                  ) {
                    importFailureInBatch =
                      'The website import failed. Correct the tool error and retry the import before making design changes.'
                  }
                  return result
                },
              },
            )
            messages.push({ role: 'user', content: results })
            continue
          }

          if (res.stop_reason === 'max_tokens' && !outputLimitNudgeSent) {
            outputLimitNudgeSent = true
            messages.push({
              role: 'user',
              content: runState.noChange
                ? 'Your response reached the output limit. Finish concisely. Only edit if the person requested changes.'
                : `Your response reached the output limit before producing an executable edit. ${LARGE_FRAME_HINT} Verify the result with screenshot_frame.`,
            })
            continue
          }

          /* a run that stopped at a website it could not reach is not pushed to
             make the change anyway: that is how a site's content gets invented */
          if (
            missingWork() &&
            runState.blockedWebsites.size === 0 &&
            !mutationNudgeSent &&
            cards.some(
              (card) =>
                !card.scope || scopeTargets(card.scope).some((t) => store.getFrame(t.frameId)?.canvasId === canvasId),
            )
          ) {
            mutationNudgeSent = true
            messages.push({
              role: 'user',
              content:
                (runState.noChange
                  ? 'If the person only wants an answer or a pause, call finish_without_changes with your reply. '
                  : '') +
                'If an edit was requested, it has not been delivered yet. Imported source frames do not count. Make only the requested change, then verify it with screenshot_frame.',
            })
            continue
          }
          if (
            cards.length > 0 &&
            uncheckedChanges(runState, canvasId).length > 0 &&
            checkReminders < MAX_CHECK_REMINDERS
          ) {
            checkReminders += 1
            messages.push({
              role: 'user',
              content: `You have not visually verified everything you changed. ${stillToCheckOn(runState, canvasId)} Inspect each render and fix any problems before finishing.`,
            })
            continue
          }
          finished = true
          break
        }
    } catch (err) {
      /* a stopped run's cards are already failed; whatever its last turn
         threw is noise, not a crash to report */
      if (canceled()) return 'ran'
      /* An API/tool crash becomes a visible, manually retryable failure. */
      crashed = true
      /* a dead credential is the one crash a human can actually fix, so it
         gets its own wording all the way through to the card — but only when
         the credential is theirs: a server-tier run has no account to
         reconnect, whatever error class its transport leaks */
      accountError = err instanceof ModelConfigurationError && model.userId ? err.message : undefined
      staleAccount = err instanceof ModelAuthError && !!model.userId
      /* likewise a model the account cannot run yet (Astra not on the plan): the
         fix is a different tier in Settings, and a retry on the same one
         would only fail the same way */
      unavailableModel = err instanceof ModelUnavailableError && !!model.userId
      /* only the person's own connection: a server-tier error is about our
         account (its billing, its limits), not one they can act on */
      if (model.userId && err instanceof Error && connectionErrors.has(err)) crashDetail = err.message
      console.error('[resident] run errored', err)
      await actions.setAgentStatus(
        canvasId,
        actor,
        accountError ??
          (staleAccount
            ? 'Your model connection expired — reconnect it'
            : unavailableModel
              ? 'Model not available on your account — pick another in Settings'
              : 'Hit a snag — waiting for a retry'),
        { failed: true },
      )
    }

    /* only a NATURALLY finished run completes its work — refused, crashed,
       or out-of-turns runs pause so nothing gets a false Done or auto-retry */
    const deliverableFrames = deliverableFrameIds(runState)
    /* a website it could not reach fails only that call: the run carries on and is
       judged by its work. It names the failure of a run that delivered nothing after it,
       which stopped there to ask for screenshots as the website error tells it to. */
    const workNow = workKey(runState)
    const blockedWebsiteAccess = [...runState.blockedWebsites.values()]
      .filter((blocked) => blocked.workThen === workNow)
      .pop()?.reason
    /* the cap stopping a run whose work is delivered and checked (often on
       a re-check after the last fix) is a finished run without its closing
       words, not a failure. Only for a run about one piece of work, since
       delivered work cannot say which of several cards it answers; with no
       rewrite left half-written; and a frame counts as checked only once the
       model has seen its screenshot and nothing has changed it since. */
    const capped = !finished && !refused && !crashed
    const cappedDone =
      capped &&
      cards.length + claimed.length + comments.length === 1 &&
      runState.rewriteDrafts.size === 0 &&
      deliveredWork(runState) &&
      !blockedWebsiteAccess &&
      uncheckedChanges(runState, canvasId, { seen: true }).length === 0
    if (cappedDone) finished = true
    const exhausted = capped && !cappedDone
    if (exhausted)
      await actions.setAgentStatus(canvasId, actor, 'Hit its limit — waiting for a retry', { failed: true })
    const noMutation = finished && missingWork() && !blockedWebsiteAccess
    const unverifiedMutation =
      finished && !blockedWebsiteAccess && cards.length > 0 && uncheckedChanges(runState, canvasId).length > 0
    if (blockedWebsiteAccess && !staleAccount) {
      await actions.setAgentStatus(canvasId, actor, 'Website blocked — needs screenshots', { failed: true })
    }
    if (noMutation)
      await actions.setAgentStatus(canvasId, actor, 'Nothing changed — waiting for a retry', { failed: true })
    if (unverifiedMutation)
      await actions.setAgentStatus(canvasId, actor, 'Change not verified — waiting for a retry', { failed: true })
    console.log(
      `[resident] run end canvas=${canvasId} agent=${role.name} turns=${turnsUsed} finished=${finished} capped=${capped} refused=${refused} crashed=${crashed} mutations=${runState.mutatedFrames.size} sources=${runState.sourceFrames.size} deliverables=${deliverableFrames.length} tokenWrites=${runState.tokenWrites} arrangeWrites=${runState.arrangeWrites} componentWrites=${runState.componentWrites} verified=${runState.verifiedFrames.size}`,
    )
    let summary = ''
    if (finished) {
      /* The closing summary remains useful when a no-op card is returned to
         the queue: it tells the human why no deliverable was accepted. */
      const last = messages[messages.length - 1]
      if (cappedDone || (last?.role === 'assistant' && Array.isArray(last.content))) {
        /* A desktop shell may supply placeholder text when the agent ends after its last tool. */
        summary =
          runState.noChange?.answer ??
          (!cappedDone && last?.role === 'assistant' && Array.isArray(last.content)
            ? last.content
                .filter((b): b is Anthropic.TextBlock => b.type === 'text')
                .map((b) => b.text)
                .join(' ')
            : CAPPED_SUMMARY)
        console.log(`[resident] summary canvas=${canvasId} ${summary.replace(/\s+/g, ' ').trim().slice(0, 500)}`)
        await actions.agentSummary(canvasId, actor, summary)
        /* the agent's answer in the Agents tab's chat, beside the prompt */
        await actions.recordWorkReply(
          canvasId,
          { cardIds: cards.map((c) => c.id), feedbackIds: claimed.map((f) => f.id) },
          summary,
          model.label,
        )
      }
    }
    if (canceled()) return 'ran'
    if (finished && !blockedWebsiteAccess && !noMutation && !unverifiedMutation) {
      for (const f of claimed) await actions.completeTaskFeedback(f.id)
      await settleComments(canvasId, comments, actor, { ok: true, summary }, runState)
      /* a card moves to the next agent in its pipeline, or finishes here */
      for (const c of cards) await actions.advanceCard(canvasId, c.id, actor)
    } else {
      let reason: string
      if (staleAccount) {
        reason =
          accountError ??
          `${model.label} turned down the connected account. Reconnect it in Settings → Doop Agent, then retry.${blockedWebsiteAccess ? ` ${blockedWebsiteAccess}` : ''}`
      } else if (unavailableModel) {
        reason = `${model.label} is not available on your connected account yet. Pick another model in Settings, then retry.`
      } else if (blockedWebsiteAccess) {
        reason = blockedWebsiteAccess
      } else if (refused) {
        reason = `${role.name} could not take this request. Retry when you are ready.`
      } else if (crashed) {
        reason = doopReason ?? crashReason(role.name, model.label, crashDetail)
        if (crashDetail)
          console.log(
            `[resident] crash detail canvas=${canvasId} provider=${model.provider} ${failureDetail(crashDetail)}`,
          )
      } else if (exhausted) {
        reason = `${role.name} hit its limit before the work was done. Anything it made is still on the canvas; retry to have it continue.`
      } else if (noMutation) {
        reason = `${role.name} finished without changing a frame or a token. Retry when you are ready.`
      } else {
        reason = `${role.name} changed a frame but could not verify it. Retry when you are ready.`
      }
      for (const f of claimed) await actions.failTaskFeedback(f.id, reason)
      await settleComments(canvasId, comments, actor, { ok: false, reason }, runState)
      for (const c of cards) {
        await actions.failCard(canvasId, c.id, reason)
      }
    }
  } finally {
    sendSignals()
    clearInterval(heartbeat)
    /* clear the status — this completes the agent's task in the panel */
    await actions.setAgentStatus(canvasId, actor, '')
  }
  return 'ran'
}

/** What the agent's panel entry currently says, or '' when nothing is open. */
async function currentStatus(canvasId: string, actor: Actor): Promise<string> {
  return (
    (await persist.readTasks(canvasId)).find((t) => isAgentsTask(t, actor) && !t.endedAt && !t.queuedBy)?.status ?? ''
  )
}
