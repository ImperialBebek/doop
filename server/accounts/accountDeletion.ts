import { eq } from 'drizzle-orm'
import { accessWrite } from '../workspaces/accessReads.ts'
import { dropCanvas } from '../canvas/actions.ts'
import { db } from '../db/index.ts'
import {
  deleteCanvas as deleteStoredCanvas,
  deleteCanvasRowOnlyFor,
  deleteMemberships,
  readCanvasesOnlyFor,
} from '../db/persist.ts'
import {
  linearOAuthStates,
  liveActivities,
  liveActivityStarters,
  onboardingProfiles,
  slackOAuthStates,
} from '../db/schema.ts'
import { dropPersonalAgents } from '../workspaces/customAgents.ts'
import { dropPersonalSkills } from '../workspaces/skills.ts'
import { store } from '../canvas/store.ts'
import { removeMember as leaveWorkspace, workspaceRolesOf } from '../workspaces/workspaceMembers.ts'

/**
 * Everything a user owns or belongs to, before better-auth removes the user
 * row (App Store rule 5.1.1(v) requires in-app account deletion). Canvases only
 * the user could reach are deleted; canvases shared with other people or living
 * in a workspace stay with them, with the user removed from the member list.
 */
export async function purgeUserData(userId: string): Promise<{ deletedCanvases: number }> {
  /* The agent installations go first: left behind, a Slack or Linear
     installation keeps its bot token, keeps queueing work billed to the
     vanished account, and blocks anyone else from connecting that workspace.
     Both job modules import auth.ts, which imports this module — hence lazy. */
  const [slack, linear] = await Promise.all([
    import('../integrations/slack/jobs.ts'),
    import('../integrations/linear/jobs.ts'),
  ])
  await slack.disconnectAgent(userId)
  await linear.disconnectAgent(userId)
  await db.delete(slackOAuthStates).where(eq(slackOAuthStates.userId, userId))
  await db.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
  /* which canvases, and the invites, as Postgres has them: each is changed there first, awaited,
     then the copy this server holds follows (its viewers are told, its actor sockets close) */
  let deletedCanvases = 0
  for (const canvasId of await readCanvasesOnlyFor(userId)) {
    /* deleted only while still theirs alone: one moved into a workspace or shared meanwhile stays */
    const deleted = await accessWrite(deleteCanvasRowOnlyFor(canvasId, userId))
    if (!deleted) continue
    deletedCanvases += 1
    /* one this server does not hold: what it stored goes too, on its actor included */
    if (!dropCanvas(canvasId)) deleteStoredCanvas(canvasId, deleted.onActor)
  }
  for (const canvasId of await accessWrite(deleteMemberships(userId))) store.memberRemoved(canvasId, userId)
  for (const workspaceId of (await workspaceRolesOf(userId)).keys()) await leaveWorkspace(workspaceId, userId)
  await db.delete(liveActivities).where(eq(liveActivities.userId, userId))
  await db.delete(liveActivityStarters).where(eq(liveActivityStarters.userId, userId))
  await db.delete(onboardingProfiles).where(eq(onboardingProfiles.userId, userId))
  await dropPersonalAgents(userId)
  await dropPersonalSkills(userId)
  return { deletedCanvases }
}
