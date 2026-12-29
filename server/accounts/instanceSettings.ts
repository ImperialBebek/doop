import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import * as authSchema from '../db/authSchema.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import { workspaceActive } from '../workspaces/workspaceBilling.ts'
import { addMember } from '../workspaces/workspaceMembers.ts'
import { getWorkspace } from '../workspaces/workspaces.ts'
import {
  DEFAULT_INSTANCE_SETTINGS,
  type InstanceSettings,
  type InstanceSettingsPatch,
  type InstanceSettingsRefusal,
  type LoginPolicy,
} from '../../shared/instanceSettings.ts'

/**
 * The instance's sign-in policy: who may create an account, whether the
 * sign-in page goes straight to SSO, and which workspace newcomers join.
 * One row in Postgres, set by the instance's admins; none means the defaults.
 */

const ROW_ID = 'instance'

/** The settings as they stand. Their default workspace may be gone since: whoever uses it looks it up. */
export async function getInstanceSettings(): Promise<InstanceSettings> {
  const { emailPasswordSignup, ssoAutoRedirect, defaultWorkspaceId } = t.instanceSettings
  const [row] = await db
    .select({ emailPasswordSignup, ssoAutoRedirect, defaultWorkspaceId })
    .from(t.instanceSettings)
    .where(eq(t.instanceSettings.id, ROW_ID))
  return row ?? DEFAULT_INSTANCE_SETTINGS
}

/** What the sign-in page is told. Auto-redirect is only ever reported on
 *  when SSO is actually configured, whatever the row says. */
export async function loginPolicy(ssoConfigured: boolean): Promise<LoginPolicy> {
  const settings = await getInstanceSettings()
  return {
    emailPasswordSignup: settings.emailPasswordSignup,
    ssoAutoRedirect: settings.ssoAutoRedirect && ssoConfigured,
  }
}

/** The facts a patch is checked against, gathered by the caller so the
 *  rule itself stays a pure function (and a unit-testable one). */
export interface PatchContext {
  ssoConfigured: boolean
  /** has any instance admin signed in through the OIDC provider? */
  ssoAdminSignedIn: boolean
  /** is the default workspace it names there? */
  workspaceExists: boolean
}

/**
 * Why a patch must be refused, or null. Auto-redirect needs SSO to exist,
 * and needs an admin to have come in through it already: turning every
 * visitor towards a provider nobody has proven works would lock the
 * instance out of its own admin pages.
 */
export function refusalFor(patch: InstanceSettingsPatch, ctx: PatchContext): InstanceSettingsRefusal | null {
  if (patch.ssoAutoRedirect) {
    if (!ctx.ssoConfigured) return 'sso_not_configured'
    if (!ctx.ssoAdminSignedIn) return 'sso_no_admin_signed_in'
  }
  if (patch.defaultWorkspaceId && !ctx.workspaceExists) return 'workspace_not_found'
  return null
}

/** Whether any admin account has an OIDC sign-in behind it. */
export async function ssoAdminSignedIn(): Promise<boolean> {
  const admins = await db
    .select({ id: authSchema.user.id })
    .from(authSchema.user)
    .where(eq(authSchema.user.role, 'admin'))
  if (!admins.length) return false
  const [row] = await db
    .select({ id: authSchema.account.id })
    .from(authSchema.account)
    .where(
      and(
        eq(authSchema.account.providerId, 'oidc'),
        inArray(
          authSchema.account.userId,
          admins.map((a) => a.id),
        ),
      ),
    )
    .limit(1)
  return !!row
}

/** Apply an admin's patch: checked, then stored. Only the fields in it are written, so what another
 *  admin saves at the same moment is kept. Answers why it was refused, or null. */
export async function updateInstanceSettings(
  patch: InstanceSettingsPatch,
  updatedBy: string,
  ssoConfigured: boolean,
): Promise<InstanceSettingsRefusal | null> {
  const refusal = refusalFor(patch, {
    ssoConfigured,
    ssoAdminSignedIn: patch.ssoAutoRedirect ? await ssoAdminSignedIn() : false,
    workspaceExists: !!patch.defaultWorkspaceId && !!(await getWorkspace(patch.defaultWorkspaceId)),
  })
  if (refusal) return refusal
  const change = { ...patch, updatedAt: Date.now(), updatedBy }
  await mustSave(
    'instanceSettings.write',
    db
      .insert(t.instanceSettings)
      .values({ id: ROW_ID, ...change })
      .onConflictDoUpdate({ target: t.instanceSettings.id, set: change }),
  )
  return null
}

/** A new account joins the instance's default workspace (Admin → Sign-in)
 *  as a member. Nothing to do without one, with one that cannot grow
 *  (billing), or for someone already in it. Called from sign-up and verification, which go on
 *  whatever fails here: they are left out, as for an inactive workspace. */
export async function joinDefaultWorkspace(userId: string): Promise<void> {
  try {
    const { defaultWorkspaceId } = await getInstanceSettings()
    const ws = defaultWorkspaceId && (await getWorkspace(defaultWorkspaceId))
    if (!ws) return
    if (await workspaceActive(ws.id)) await addMember(ws.id, userId, 'member', ws.ownerId)
    else console.warn(`[accounts] default workspace ${ws.name} is inactive — ${userId} not added`)
  } catch (error) {
    console.error(`[accounts] ${userId} could not join the default workspace`, error)
  }
}
