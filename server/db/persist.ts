/**
 * What the server reads from Postgres and writes to it. Memory is the hot path; the rows follow it
 * in one of two ways:
 *
 * - A row (a canvas's own, a task, a comment, a token, a guideline, a line of activity) goes with
 *   the operation that changed it: a function that takes a `RowBatch` adds to what the commit
 *   stores before anyone is answered (`storeRow`, server/db/writes/journal.ts).
 * - Frames, their versions and components are written in the background, after the commit.
 *
 * Nothing on the live path (presence, cursors, reveal ticks) awaits the database.
 *
 * The code is in persist/, a file per area. The rest of the server imports it from here, the one module a test without
 * a database replaces (tests/support/persistStandIn.ts); the files in persist/ import each other directly.
 */
export {
  noteActorSettings,
  saveCanvas,
  type CanvasAccessChange,
  writeCanvasAccess,
  claimCanvasRow,
  insertCanvas,
  insertCanvasIn,
  writeCanvasListing,
  saveCanvasCopy,
  savePageCopy,
} from './persist/canvases.ts'
export { readCanvas } from './persist/readCanvas.ts'
export {
  deleteCanvasRows,
  readCanvasesOnlyFor,
  deleteCanvasRowOnlyFor,
  deleteCanvas,
} from './persist/canvasDeletion.ts'
export { saveMember, saveMemberRole, deleteMember, deleteMemberships } from './persist/members.ts'
export {
  saveFrame,
  saveFrameNow,
  frameWritePending,
  frameWriteBusy,
  retryFrameWrite,
  saveFramePage,
  writeAssetRefs,
  refreshAssetRefs,
  dropFrameSaves,
  deleteFrame,
  frameCanvasId,
} from './persist/frames.ts'
export { saveFrameVersion, appendFrameVersion, listFrameVersions, getFrameVersion } from './persist/frameVersions.ts'
export {
  saveComponent,
  deleteComponent,
  saveLibraryComponent,
  deleteLibraryComponent,
  libraryCanvasIds,
  saveToken,
  deleteToken,
} from './persist/componentsAndTokens.ts'
export {
  saveGuideline,
  deleteGuideline,
  saveGuidelineVersion,
  listGuidelineVersions,
  guidelineCounts,
} from './persist/guidelines.ts'
export {
  saveDecision,
  setDecisionSummary,
  deleteDecision,
  readDecisions,
  hasDecision,
  insertProposal,
  answerProposal,
  readProposals,
} from './persist/memory.ts'
export {
  type WorkOf,
  type DecideWork,
  type Tried,
  type ChangedWork,
  insertCardIn,
  failCardsIn,
  changeWork,
  changeWorkWith,
  hasAnnouncedTask,
  readTasks,
  readTask,
  readOpenCards,
  taskCanvasId,
  readAgentWork,
  canvasesWithOpenTasks,
  canvasesWithWaitingCards,
} from './persist/tasks.ts'
export {
  readFeedback,
  readWaitingFeedback,
  insertFeedback,
  changeFeedback,
  readFeedbackEntry,
  canvasesWithWaitingFeedback,
} from './persist/feedback.ts'
export {
  readComments,
  readComment,
  readThread,
  readWaitingComments,
  canvasesWithWaitingComments,
  insertComment,
  changeComments,
  rewordComment,
  moveThread,
  resolveComments,
  type LegacyComment,
} from './persist/comments.ts'
export { readActivity, readRecentActivity, saveActivity } from './persist/activity.ts'
export { pendingWrites, flush, settleWrites, canvasWritesPending } from './persist/pendingWrites.ts'
export { type Hydrated, hydrate, anyCanvas, settleInterruptedWork, importLegacyJson } from './persist/boot.ts'
export { writeFailureCounts } from './writes/lifecycle.ts'
export { componentWritePending, pendingComponentWrites } from './writes/componentQueue.ts'
export { forgetRevisionsFiled, readComponentRevisions } from './writes/componentRows.ts'
export { viewAssetsThrough } from './writes/frameRow.ts'
export { restFramesThrough } from './writes/restingHtml.ts'
