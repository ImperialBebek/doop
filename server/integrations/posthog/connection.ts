import { and, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '../../db/index.ts'
import { integrations } from '../../db/schema.ts'
import { apiBaseFrom, hogql, listProjects, PostHogError, type PostHogAuth } from './client.ts'

const owned = (userId: string) => and(eq(integrations.userId, userId), eq(integrations.provider, 'posthog'))

/** A connection ready to query: the instance, the key and the one project
 *  its owner picked. */
export interface PostHogConnection extends PostHogAuth {
  projectId: string
  projectName: string
}

export async function getConnection(userId: string): Promise<PostHogConnection | undefined> {
  const [row] = await db.select().from(integrations).where(owned(userId))
  const project = row?.accounts[0]
  if (!row?.apiBase || !project) return undefined
  return { apiBase: row.apiBase, apiKey: row.accessToken, projectId: project.id, projectName: project.name }
}

export async function connectionStatus(userId: string) {
  const [row] = await db.select().from(integrations).where(owned(userId))
  const project = row?.accounts[0]
  if (!row?.apiBase || !project) return { connected: false }
  return {
    connected: true,
    host: row.apiBase,
    projectId: project.id,
    accountName: project.name,
    connectedAt: row.connectedAt,
  }
}

function checkKey(raw: string) {
  const apiKey = raw.trim()
  if (!/^phx_[A-Za-z0-9_-]{16,200}$/.test(apiKey)) {
    throw new PostHogError('Enter a PostHog personal API key (it starts with phx_).', 400)
  }
  return apiKey
}

/** The projects a key can read, so the person can pick one. Saves nothing. */
export async function projectsFor(host: string, key: string) {
  const projects = await listProjects({ apiBase: apiBaseFrom(host), apiKey: checkKey(key) })
  if (projects.length === 0) throw new PostHogError('This key reaches no projects. Check its organization.', 409)
  return projects
}

/** Connect one project, after proving the key can both see it and query it. */
export async function connect(userId: string, input: { host: string; key: string; projectId: string }) {
  const auth = { apiBase: apiBaseFrom(input.host), apiKey: checkKey(input.key) }
  const project = (await listProjects(auth)).find((candidate) => candidate.id === input.projectId)
  if (!project) throw new PostHogError('This key cannot read that project.', 400)
  await hogql(auth, project.id, 'SELECT 1')
  const now = Date.now()
  const values = {
    accessToken: auth.apiKey,
    apiBase: auth.apiBase,
    accountName: project.name,
    accounts: [project],
    refreshToken: null,
    expiresAt: null,
    connectedAt: now,
    updatedAt: now,
  }
  await db
    .insert(integrations)
    .values({ id: nanoid(8), userId, provider: 'posthog', ...values })
    .onConflictDoUpdate({ target: [integrations.userId, integrations.provider], set: values })
}

export async function disconnect(userId: string) {
  await db.delete(integrations).where(owned(userId))
}
