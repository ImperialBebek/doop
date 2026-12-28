import { FREE_UPLOAD_BYTES, PRO_UPLOAD_BYTES } from '../../shared/billing.ts'
import type { FontScope } from '../../shared/fonts.ts'
import { billingEnabled } from './billing.ts'
import { store } from '../canvas/store.ts'
import { planFor, workspaceActive } from './workspaceBilling.ts'

/**
 * What the Pro plan adds beyond a shared workspace: bigger uploads and an
 * unlimited font library. Pro is a workspace subscription, so a perk applies
 * where the work happens in a paid workspace, and to anyone who belongs to
 * one, on their personal canvases too. A server without billing gives
 * everyone everything, as it does workspaces.
 */

/** Whether a person is on Pro: a member of a live paid workspace. */
async function isProUser(userId: string | undefined): Promise<boolean> {
  if (!billingEnabled()) return true
  return !!userId && (await planFor(userId)) === 'team'
}

async function isProWorkspace(workspaceId: string | null | undefined): Promise<boolean> {
  return !!workspaceId && (await workspaceActive(workspaceId))
}

/** The largest image a person may upload to a canvas. */
async function uploadLimit(input: { canvasId?: string; userId?: string }): Promise<number> {
  /* taken before the first wait: an idle canvas may leave memory during it */
  const canvas = input.canvasId ? store.getCanvas(input.canvasId) : undefined
  if (await isProUser(input.userId)) return PRO_UPLOAD_BYTES
  return (await isProWorkspace(canvas?.workspaceId)) ? PRO_UPLOAD_BYTES : FREE_UPLOAD_BYTES
}

/** Whether a font library may grow past the Free plan's families. */
export async function unlimitedFonts(scope: FontScope, userId: string): Promise<boolean> {
  if (!billingEnabled()) return true
  return 'workspaceId' in scope ? isProWorkspace(scope.workspaceId) : isProUser(userId)
}

const MB = 1024 * 1024

/** What follows a Free limit in a refusal: what Pro allows. */
function proNote(limit: number): string {
  return limit < PRO_UPLOAD_BYTES ? ` on the Free plan; Pro uploads up to ${PRO_UPLOAD_BYTES / MB} MB` : ''
}

/** The cap createAsset applies to one person's upload, and its refusals:
 *  `message` for a file of known size, `exceeded` for a stream cut short. */
export async function uploadCap(input: { canvasId?: string; userId?: string }) {
  const bytes = await uploadLimit(input)
  return {
    bytes,
    message: (size: number) => `file is ${(size / MB).toFixed(1)} MB — the limit is ${bytes / MB} MB${proNote(bytes)}`,
    exceeded: `file exceeds the ${bytes / MB} MB limit${proNote(bytes)}`,
  }
}
