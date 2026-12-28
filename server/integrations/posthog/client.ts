import { z } from 'zod'
import { env } from '../../env.ts'
import { fetchPinnedPublicUrl, parsePublicHttpUrl, readBodyBounded } from '../../lib/publicUrl.ts'

/** PostHog's two clouds. Anything else is a self-hosted instance, reached
 *  only at a public address (POSTHOG_ALLOW_PRIVATE_HOSTS lifts that). */
const POSTHOG_CLOUDS = { us: 'https://us.posthog.com', eu: 'https://eu.posthog.com' } as const

export class PostHogError extends Error {
  readonly status: number

  constructor(message: string, status = 502) {
    super(message)
    this.status = status
  }
}

/** The instance's origin, from what a person typed: a cloud's name, the app
 *  URL they copied (`https://us.posthog.com/project/1`), or their own host. */
export function apiBaseFrom(raw: string): string {
  const value = raw.trim().toLowerCase()
  if (value === 'us' || value === 'eu') return POSTHOG_CLOUDS[value]
  let url: URL
  try {
    url = env.POSTHOG_ALLOW_PRIVATE_HOSTS
      ? new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`)
      : parsePublicHttpUrl(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`)
  } catch {
    throw new PostHogError('Enter your PostHog address, e.g. https://us.posthog.com.', 400)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new PostHogError('Use an https:// address.', 400)
  if (url.protocol === 'http:' && !env.POSTHOG_ALLOW_PRIVATE_HOSTS) {
    throw new PostHogError('Use an https:// address.', 400)
  }
  /* the app domains answer the API too, but the ingestion hosts do not */
  const host = url.host
    .replace(/^(us|eu)\.i\.posthog\.com$/, '$1.posthog.com')
    .replace(/^app\.posthog\.com$/, 'us.posthog.com')
  return `${url.protocol}//${host}`
}

function isCloud(apiBase: string) {
  return (Object.values(POSTHOG_CLOUDS) as string[]).includes(apiBase)
}

export interface PostHogAuth {
  apiBase: string
  apiKey: string
}

async function send(auth: PostHogAuth, path: string, init: { method?: string; body?: unknown }): Promise<Response> {
  const url = `${auth.apiBase}${path}`
  const request = {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${auth.apiKey}`, 'Content-Type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    redirect: 'manual' as const,
    signal: AbortSignal.timeout(30_000),
  }
  /* a self-hosted address is the person's own input: connect only to the
     public address it resolved to, so a rebinding name cannot reach inside */
  if (isCloud(auth.apiBase) || env.POSTHOG_ALLOW_PRIVATE_HOSTS) return fetch(url, request)
  return fetchPinnedPublicUrl(url, request)
}

/** One PostHog API call. Upstream error text is never forwarded: it can echo
 *  the request or the key. */
async function posthogApi<T>(
  auth: PostHogAuth,
  path: string,
  schema: z.ZodType<T>,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  let response: Response
  try {
    response = await send(auth, path, init)
  } catch {
    throw new PostHogError('Could not reach PostHog at this address. Check it and try again.')
  }
  if (!response.ok) await response.body?.cancel().catch(() => {})
  if (response.status === 401) throw new PostHogError('PostHog rejected this key. Create a new personal API key.', 409)
  if (response.status === 403) {
    throw new PostHogError('This key is missing a scope Doop needs: give it project:read and query:read.', 409)
  }
  if (response.status === 404) throw new PostHogError('PostHog has no such project for this key.', 404)
  if (response.status === 429) throw new PostHogError('PostHog rate limit reached. Try again in a minute.', 429)
  if (response.status >= 300 && response.status < 400) {
    throw new PostHogError('This address redirects elsewhere. Enter the PostHog address itself.', 400)
  }
  if (!response.ok) throw new PostHogError('PostHog could not complete this request.')
  // These are short, paginated results. Limit the decoded stream even if a server omits its length.
  const body = await readBodyBounded(response, 4 * 1024 * 1024)
    .then((bytes): unknown => JSON.parse(bytes.toString('utf8')))
    .catch(() => null)
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new PostHogError('PostHog returned an unexpected response.')
  return parsed.data
}

const projectsSchema = z.object({
  results: z.array(z.object({ id: z.number(), name: z.string() })),
  next: z.string().nullish(),
})

const PROJECTS_PAGE = 100
/** a bound on the walk, far past any real organization */
const MAX_PROJECT_PAGES = 20

/** The projects the key reaches in its current organization, every page of
 *  them. The pages are asked by offset on our own path: `next` only says
 *  whether there is one, its URL is never followed. */
export async function listProjects(auth: PostHogAuth) {
  const projects: { id: string; name: string }[] = []
  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const { results, next } = await posthogApi(
      auth,
      `/api/organizations/@current/projects/?limit=${PROJECTS_PAGE}&offset=${page * PROJECTS_PAGE}`,
      projectsSchema,
    )
    projects.push(...results.map((project) => ({ id: String(project.id), name: project.name })))
    if (!next || results.length === 0) break
  }
  return projects
}

const querySchema = z.object({ results: z.array(z.array(z.unknown())), columns: z.array(z.string()).optional() })

/** Run a HogQL query in a project. Every value from outside goes in `values`
 *  and is referenced as `{name}`: PostHog binds it, nothing is spliced. */
export async function hogql(
  auth: PostHogAuth,
  projectId: string,
  query: string,
  values: Record<string, string | number | string[]> = {},
): Promise<unknown[][]> {
  if (!/^\d{1,12}$/.test(projectId)) throw new PostHogError('Pick a PostHog project again.', 409)
  const { results } = await posthogApi(auth, `/api/projects/${projectId}/query/`, querySchema, {
    method: 'POST',
    body: { query: { kind: 'HogQLQuery', query, values } },
  })
  return results
}
