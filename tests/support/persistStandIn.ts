import { isAgentsTask } from '../../shared/agentIdentity.ts'
import type {
  ActivityItem,
  AgentTask,
  DesignDecision,
  ElementComment,
  FrameVersion,
  TaskFeedback,
} from '../../shared/types.ts'

/*
 * server/db/persist.ts for a test that runs without a database: one that takes every write and
 * holds nothing to read. Activity lines, tasks, comments, feedback, decisions and frame versions are remembered, since the
 * server keeps none of them in memory: it lists them from here as it would from Postgres, and a test reads
 * them with `activityOf`, `storedComments`, `storedFeedback`, `decisionsOf` and `filedVersions`.
 *
 *   vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
 *
 * A test about one call replaces just that one, `persistStandIn({ saveActivity: (_rows, _canvasId, item) => … })`,
 * or watches it with `vi.spyOn(persist, 'changeWork')`.
 */

type Persist = typeof import('../../server/db/persist.ts')
type ChangedWork = import('../../server/db/persist.ts').ChangedWork

const activity: { canvasId: string; item: ActivityItem }[] = []

/** A canvas's activity lines as stored, newest first (as the Activity tab reads them). */
export function activityOf(canvasId: string): ActivityItem[] {
  return activity
    .filter((entry) => entry.canvasId === canvasId)
    .map((entry) => entry.item)
    .reverse()
}

const decisions: { canvasId: string; decision: DesignDecision }[] = []

/** A canvas's decisions as stored, newest first. */
export function decisionsOf(canvasId: string): DesignDecision[] {
  return decisions
    .filter((entry) => entry.canvasId === canvasId)
    .map((entry) => entry.decision)
    .reverse()
}

export function forgetDecisions(): void {
  decisions.length = 0
}

/** Every comment as stored, oldest first. A test fills it, and empties it with `storedComments.length = 0`. */
export const storedComments: ElementComment[] = []

const COMMENT_IS: Record<string, (comment: ElementComment) => boolean> = {
  open: (c) => !c.resolvedAt,
  waiting: (c) => !!c.forAgent && !c.claimedBy && !c.failedAt && !c.resolvedAt,
  failed: (c) => !!c.failedAt && !c.resolvedAt,
  unstamped: (c) => !!c.frameId && !c.elementId,
}

const commentsWhere = (is: (comment: ElementComment) => boolean) => structuredClone(storedComments.filter(is))

/** Feedback as stored, oldest first, to be used as `storedComments`. */
export const storedFeedback: TaskFeedback[] = []

const FEEDBACK_IS: Record<string, (feedback: TaskFeedback) => boolean> = {
  waiting: (f) => !f.deliveredAt && !f.failedAt,
  failed: (f) => !!f.failedAt,
  any: () => true,
}

const feedbackWhere = (is: (feedback: TaskFeedback) => boolean) => structuredClone(storedFeedback.filter(is))

/** Tasks as last saved, oldest first. */
const storedTasks: { canvasId: string; task: AgentTask }[] = []

/** One of a canvas's tasks as stored, however old. */
const taskOn = (canvasId: string, id: string) =>
  structuredClone(storedTasks.find((entry) => entry.canvasId === canvasId && entry.task.id === id)?.task)

/** A canvas's newest tasks as stored and its open cards, newest first. */
export const tasksOf = (canvasId: string) =>
  structuredClone(storedTasks.filter((entry) => entry.canvasId === canvasId).map((entry) => entry.task))
    .reverse()
    .sort((a, b) => b.startedAt - a.startedAt)
    .filter((task, at) => at < 100 || (task.queuedBy && !task.endedAt))

function saveTask(canvasId: string, saved: AgentTask) {
  /* a field set to undefined is one the row no longer has */
  const task = JSON.parse(JSON.stringify(saved)) as AgentTask
  const entry = storedTasks.find((stored) => stored.task.id === task.id)
  if (entry) entry.task = task
  else storedTasks.push({ canvasId, task })
}

/** Have a canvas hold exactly these tasks, given newest first as `readTasks` answers them. */
export function storeTasks(canvasId: string, tasks: readonly AgentTask[]) {
  const others = storedTasks.filter((entry) => entry.canvasId !== canvasId)
  storedTasks.splice(0, Infinity, ...others)
  for (const task of [...tasks].reverse()) saveTask(canvasId, task)
}

const openCardsOf = (canvasId: string) => tasksOf(canvasId).filter((task) => task.queuedBy && !task.endedAt)

/** An agent's open tasks as stored, newest first, its cards among them. */
const openTasksOf = (canvasId: string, agent: Parameters<Persist['hasAnnouncedTask']>[1]) =>
  tasksOf(canvasId).filter((task) => isAgentsTask(task, agent) && !task.endedAt)

function workOf(canvasId: string, of: Parameters<Persist['changeWork']>[1]): AgentTask[] {
  if (of === 'cards') return openCardsOf(canvasId)
  return of.id ? [taskOn(canvasId, of.id)].filter((task) => !!task) : openTasksOf(canvasId, of.agent!)
}

function changeWork(...[canvasId, of, decide]: Parameters<Persist['changeWork']>): ChangedWork {
  const stored = decide(workOf(canvasId, of)).map((task) => {
    saveTask(canvasId, task)
    return taskOn(canvasId, task.id)!
  })
  return { stored, now: stored }
}

/** Change the stored records that are so; a field set to null is one the record no longer has. */
function changeStored<T extends object>(stored: T[], is: (record: T) => boolean, set: object): T[] {
  const gone = Object.entries(set).flatMap(([name, value]) => (value === null ? [name] : []))
  const changed = stored.filter(is)
  for (const record of changed) {
    Object.assign(record, set)
    for (const name of gone) Reflect.deleteProperty(record, name)
  }
  return structuredClone(changed)
}

const inThread = (of: ElementComment) => (c: ElementComment) =>
  c.id === (of.parentId ?? of.id) || c.parentId === (of.parentId ?? of.id)

const placeOf = ({ frameId, elementId, elementOrigin, snippet, pageId, x, y }: ElementComment) =>
  structuredClone({ frameId, elementId, elementOrigin, snippet, pageId, x, y })

/** Every frame version filed, oldest first. A test empties it with `filedVersions.length = 0`. */
export const filedVersions: FrameVersion[] = []

const nothing = () => {}
const written = async () => {}
const notFound = async () => undefined
const none = async () => []
const no = () => false

/* typed as the module: a function persist.ts gains fails the type check until it is here */
const standIn: Persist = {
  /* canvases, and who may open them */
  noteActorSettings: nothing,
  saveCanvas: nothing,
  insertCanvas: written,
  insertCanvasIn: written,
  insertCardIn: written,
  failCardsIn: written,
  saveCanvasCopy: notFound,
  savePageCopy: written,
  claimCanvasRow: async () => true,
  writeCanvasAccess: async (_canvasId, change) => ({ linkClosed: false, unlisted: !!change.unlist, token: null }),
  writeCanvasListing: async (_canvasId, listing) => (listing ? Date.now() : null),
  saveMember: written,
  saveMemberRole: written,
  deleteMember: written,
  deleteMemberships: none,
  deleteCanvas: nothing,
  deleteCanvasRows: nothing,
  deleteCanvasRowOnlyFor: async () => ({ onActor: false }),
  readCanvas: notFound,
  readCanvasesOnlyFor: none,
  anyCanvas: async () => false,
  canvasWritesPending: no,

  /* frames, their versions and the assets they name */
  restFramesThrough: nothing,
  viewAssetsThrough: nothing,
  saveFrame: nothing,
  saveFrameNow: written,
  saveFramePage: nothing,
  deleteFrame: nothing,
  dropFrameSaves: nothing,
  retryFrameWrite: nothing,
  frameWritePending: no,
  frameWriteBusy: no,
  frameCanvasId: notFound,
  refreshAssetRefs: nothing,
  writeAssetRefs: written,
  saveFrameVersion: (version) => void filedVersions.push(version),
  appendFrameVersion: async (version) => void filedVersions.push(version),
  listFrameVersions: async (frameId) =>
    filedVersions
      .filter((version) => version.frameId === frameId)
      .map(({ html, ...info }) => ({ ...info, htmlBytes: html.length }))
      .reverse(),
  getFrameVersion: async (frameId, versionId) =>
    filedVersions.find((version) => version.frameId === frameId && version.id === versionId),

  /* components, tokens, guidelines and memory */
  saveComponent: nothing,
  deleteComponent: nothing,
  componentWritePending: no,
  pendingComponentWrites: written,
  forgetRevisionsFiled: nothing,
  readComponentRevisions: async () => new Map(),
  saveLibraryComponent: nothing,
  deleteLibraryComponent: nothing,
  libraryCanvasIds: none,
  readLibraryLinksIn: none,
  readPublishedIn: none,
  saveToken: nothing,
  deleteToken: nothing,
  saveGuideline: nothing,
  deleteGuideline: nothing,
  saveGuidelineVersion: nothing,
  listGuidelineVersions: none,
  guidelineCounts: async () => new Map(),
  saveDecision: (_rows, canvasId, decision) => void decisions.push({ canvasId, decision }),
  setDecisionSummary: notFound,
  deleteDecision: notFound,
  insertProposal: async () => true,
  answerProposal: notFound,
  readDecisions: async (canvasId) => decisionsOf(canvasId),
  hasDecision: async (canvasId, text) => decisionsOf(canvasId).some((decision) => decision.text === text),
  readProposals: none,

  /* tasks, feedback, comments and activity */
  changeWork: async (...change) => changeWork(...change),
  changeWorkWith: (_rows, canvasId, of, decide, changed) => changed(changeWork(canvasId, of, decide)),
  hasAnnouncedTask: async (canvasId, agent) => openTasksOf(canvasId, agent).some((task) => !task.auto),
  readTasks: async (canvasId) => tasksOf(canvasId),
  readTask: async (canvasId, id) => taskOn(canvasId, id),
  readOpenCards: async (canvasId) => openCardsOf(canvasId),
  taskCanvasId: async (id) => storedTasks.find((entry) => entry.task.id === id)?.canvasId,
  readAgentWork: async () => new Map(),
  canvasesWithOpenTasks: async () => new Set(),
  canvasesWithWaitingCards: async (ids) =>
    new Set(
      storedTasks
        .filter(({ canvasId }) => !ids || ids.includes(canvasId))
        .filter(({ task }) => task.queuedBy && !task.agentName && !task.failedAt && !task.endedAt)
        .filter(({ task }) => !task.payload?.outside)
        .map(({ canvasId }) => canvasId),
    ),
  canvasesWithWaitingComments: async (ids) =>
    new Set(commentsWhere((c) => COMMENT_IS.waiting!(c) && ids.includes(c.canvasId)).map((c) => c.canvasId)),
  canvasesWithWaitingFeedback: async (ids) =>
    new Set(feedbackWhere((f) => FEEDBACK_IS.waiting!(f) && ids.includes(f.canvasId)).map((f) => f.canvasId)),
  readFeedback: async (canvasId) => feedbackWhere((f) => f.canvasId === canvasId).reverse(),
  readFeedbackEntry: async (id) => feedbackWhere((f) => f.id === id)[0],
  readWaitingFeedback: async (canvasId) =>
    feedbackWhere((f) => f.canvasId === canvasId && FEEDBACK_IS.waiting!(f)).map((f) => {
      const agentKey = taskOn(canvasId, f.taskId)?.agentKey
      return { ...f, ...(agentKey && { agentKey }) }
    }),
  insertFeedback: async (feedback) => {
    storedFeedback.push(structuredClone(feedback))
    return [structuredClone(feedback)]
  },
  changeFeedback: async (ids, state, set) =>
    changeStored(storedFeedback, (f) => ids.includes(f.id) && FEEDBACK_IS[state]!(f), set),
  settleInterruptedWork: written,
  readComments: async (canvasId) => commentsWhere((c) => c.canvasId === canvasId).reverse(),
  readComment: async (id) => commentsWhere((c) => c.id === id)[0],
  readThread: async (comment) => commentsWhere(inThread(comment)),
  readWaitingComments: async (canvasId) => commentsWhere((c) => c.canvasId === canvasId && COMMENT_IS.waiting!(c)),
  insertComment: async (comment) => {
    const thread = storedComments.find((c) => c.id === comment.parentId && !c.resolvedAt)
    if (comment.parentId && !thread) return []
    const at = Math.max(comment.at, ...storedComments.filter(inThread(comment)).map((c) => c.at + 1))
    storedComments.push({ ...comment, ...(thread && placeOf(thread)), at })
    return commentsWhere((c) => c.id === comment.id)
  },
  changeComments: async (ids, state, set) =>
    changeStored(storedComments, (c) => ids.includes(c.id) && COMMENT_IS[state]!(c), {
      ...set,
      ...(set.forAgent === false && { forAgent: null }),
    }),
  rewordComment: async (comment, text) =>
    changeStored(storedComments, (c) => c.id === comment.id && !c.resolvedAt && c.editedAt === comment.editedAt, {
      text,
      editedAt: Math.max(Date.now(), (comment.editedAt ?? comment.at) + 1),
    }),
  moveThread: async (root, anchor) =>
    changeStored(storedComments, inThread(root), {
      ...{ frameId: null, elementId: null, elementOrigin: null, pageId: null, x: null, y: null },
      ...anchor,
    }),
  resolveComments: async (comment, by) =>
    changeStored(storedComments, (c) => (c.id === comment.id || c.parentId === comment.id) && !c.resolvedAt, {
      resolvedBy: by,
      resolvedAt: Date.now(),
    }),
  saveActivity: (_rows, canvasId, item) => void activity.push({ canvasId, item }),
  readActivity: async (canvasId, limit) => activityOf(canvasId).slice(0, limit),
  readRecentActivity: async (canvasIds, limit) =>
    activity
      .filter((entry) => canvasIds.includes(entry.canvasId))
      .map(({ canvasId, item }) => ({ ...item, canvasId }))
      .reverse()
      .slice(0, limit),

  /* boot, shutdown and what is still on its way */
  hydrate: async () => ({ legacyComments: [] }),
  importLegacyJson: async () => null,
  pendingWrites: () => ({ background: 0, awaited: 0, frames: 0, framesBeingWritten: 0, components: 0 }),
  flush: async () => ({ background: 0, awaited: 0, frames: 0, framesBeingWritten: 0, components: 0 }),
  settleWrites: written,
  writeFailureCounts: () => ({}),
}

/** The module a `vi.mock` of persist.ts answers with; `replaced` are the functions a test is about. */
export function persistStandIn(replaced: Partial<Persist> = {}): Persist {
  return { ...standIn, ...replaced }
}
