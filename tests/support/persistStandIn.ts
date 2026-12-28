import type { ActivityItem, DesignDecision, FrameVersion } from '../../shared/types.ts'

/*
 * server/db/persist.ts for a test that runs without a database: one that takes every write and
 * holds nothing to read. Activity lines, decisions and frame versions are remembered, since the server
 * keeps none of them in memory: it lists them from here as it would from Postgres, and a test reads them
 * with `activityOf`, `decisionsOf` and `filedVersions`.
 *
 *   vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
 *
 * A test about one call replaces just that one, `persistStandIn({ saveTask: (_rows, _canvasId, task) => … })`,
 * or watches it with `vi.spyOn(persist, 'saveTask')`.
 */

type Persist = typeof import('../../server/db/persist.ts')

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
  loadLibraryComponents: none,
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
  saveTask: nothing,
  saveFeedback: nothing,
  readTasks: async () => ({ tasks: [], feedback: [] }),
  taskCanvasId: notFound,
  feedbackCanvasId: notFound,
  readTaskSummaries: async () => ({ agents: [], open: new Map() }),
  canvasesWithOpenTasks: async () => new Set(),
  canvasesWithWaitingCards: async () => new Set(),
  canvasesWithWaitingComments: async () => new Set(),
  canvasesWithWaitingFeedback: async () => new Set(),
  settleInterruptedWork: written,
  saveComment: nothing,
  readComments: none,
  readCommentCanvas: notFound,
  hasOpenAgentComments: async () => false,
  saveActivity: (_rows, canvasId, item) => void activity.push({ canvasId, item }),
  readActivity: async (canvasId, limit) => activityOf(canvasId).slice(0, limit),
  readRecentActivity: async (canvasIds, limit) =>
    activity
      .filter((entry) => canvasIds.includes(entry.canvasId))
      .map(({ canvasId, item }) => ({ ...item, canvasId }))
      .reverse()
      .slice(0, limit),

  /* boot, shutdown and what is still on its way */
  hydrate: async () => ({ legacyCommentSelectors: new Map() }),
  importLegacyJson: async () => null,
  pendingWrites: () => ({ background: 0, awaited: 0, frames: 0, versions: 0, components: 0 }),
  flush: async () => ({ background: 0, awaited: 0, frames: 0, versions: 0, components: 0 }),
  settleWrites: written,
  writeFailureCounts: () => ({}),
}

/** The module a `vi.mock` of persist.ts answers with; `replaced` are the functions a test is about. */
export function persistStandIn(replaced: Partial<Persist> = {}): Persist {
  return { ...standIn, ...replaced }
}
