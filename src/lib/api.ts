import { nanoid } from 'nanoid'
import type { PropertyCommand } from '../../shared/componentPropertyCommand'
import type { InstanceChange } from '../../shared/componentCommands'
import { SEND_WHOLE, compactSave, editedHtml } from '../../shared/compactSave'
import { useStore } from './store'
import { frameHtmlReady } from './pages'
import { noteOwnEdit } from './actorReads'
import { reportFailedResponse, reportNetworkFailure, routeOf } from './apiFailures'
import { urlOf } from './apiUrl'
import { beginLocalEdit, dropLocalHtml } from './localEdits'
import type { InstanceSettingsPatch } from '../../shared/instanceSettings'
import { beginFrameSave } from './frameSaves'
import { COMPOSES_HEADER } from '../../shared/frameCompose'
import { frameSource } from './frameCompose'
import { EditConflict, actorTakes, editOnActor } from './actorFrames'
import type { StackWrite } from '../../shared/frameStack'
import type { FrameStatus } from '../../shared/frameStatuses'
import type { PrintColor } from '../../shared/printColors'
import type { ApiRouteKey, RouteAnswer, RouteBody, RouteInput } from '../../shared/api'
import type { AdminAgentFeedback } from '../../shared/api/admin'
import type { RepoScreen } from '../../shared/api/github'
import type { WebsiteImportResult } from '../../shared/api/imports'
import type { CustomProviderInput, ModelAccountKind, ModelKeyKind } from '../../shared/api/modelAccounts'
import type { GivenRole } from '../../shared/api/workspaces'
import type { CliAgentId, LocalAgentKind, LocalAgentPreference, LocalAgentResult } from '../../shared/localAgent'
import type { ImageDescriptionMode } from '../../shared/imageDescriptions'
import type { RunnerPick, RunnerProvider } from '../../shared/agentRunner'
import type { CustomProviderKind } from '../../shared/customProvider'
import type { NotificationPrefs } from '../../shared/notifications'
import type { AgentFeedbackKind } from '../../shared/agentFeedback'
import type { OnboardingAnswers } from '../../shared/onboarding'
import type { ProductFeedbackInput } from '../../shared/productFeedback'
import type { CanvasGuide, ClientCanvas, CanvasPageInfo, CardScope, ElementComment, Frame } from '../../shared/types'
import type { BillingInterval } from '../../shared/billing'
import type { CanvasRole, LinkAccess } from '../../shared/canvasRole'
import type { CommentAnchorInput } from '../../shared/comments'
import type { DesignTokenInput, ThemeRename } from '../../shared/designTokens'

import { isConflict } from './history/entries'
import { getIdentity, tabId } from './identity'
import { isLeaving, keptAlive, untilLeaving } from './leaving'
import { editorSession } from './editorSession'
import { saveInOrder } from './saveOrder'
import { takeTurn, type Turn } from './saveTurns'
import { watchTheirSaves } from './theirSaves'

/** @public for the add-ons' connections, which find their own state in it */
export type { IntegrationsStatus } from '../../shared/api/integrations'

/** What a save of a frame starts from, taken as it is made: it can wait for others, and another canvas be open by then. */
export function madeSave(frameId: string) {
  const state = useStore.getState()
  const { canvas } = state
  const madeOn = canvas?.frames.find(({ id }) => id === frameId)?.updatedAt
  return { canvas, ready: frameHtmlReady(state, frameId), overtaken: watchTheirSaves(frameId, madeOn) }
}
/** `turn`: the place it already has among the frame's saves */
type MadeSave = ReturnType<typeof madeSave> & { turn?: Turn }

function actor() {
  const { clientId, name } = getIdentity()
  return { clientId, tab: tabId, name, kind: 'user' as const }
}

export class ApiError extends Error {
  status: number
  body: Record<string, unknown>
  /** seconds the server asked to wait before trying again (`Retry-After`), when it said */
  retryAfterS?: number
  constructor(status: number, text: string, retryAfterS?: number) {
    super(`${status} ${text}`)
    this.status = status
    if (retryAfterS !== undefined) this.retryAfterS = retryAfterS
    try {
      this.body = JSON.parse(text)
    } catch {
      this.body = {}
    }
  }
}

/** The paywall: a 402 naming the workspace that needs a plan. Every surface
 *  that can grow a workspace turns this into the upgrade modal for it. */
export function paywalledWorkspace(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 402) return null
  return typeof err.body.workspaceId === 'string' ? err.body.workspaceId : null
}

/** A new canvas made from an open one: in that canvas's workspace, or in the
 *  account's own space when the workspace is not theirs to add to (a canvas
 *  shared from a team they are not in), as a duplicate lands. A workspace
 *  without a plan still answers with its paywall. */
export async function createCanvasBeside(workspaceId: string | undefined): Promise<ClientCanvas> {
  if (!workspaceId) return api.createCanvas('Untitled canvas')
  try {
    return await api.createCanvas('Untitled canvas', workspaceId)
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 404) throw err
    return api.createCanvas('Untitled canvas')
  }
}

export function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return String(err.body.error ?? err.body.message ?? fallback)
  return fallback
}

/** A `.catch` for a canvas action whose success shows itself (a broadcast, the list it changes):
 *  its failure says why in the canvas's toast instead of only in the console. */
export function noticeFailure(fallback: string): (err: unknown) => void {
  return (err) => useStore.getState().pushNotice(errorMessage(err, fallback))
}

/** `route` names the request in a failure report; one is worked out from the URL without it. */
export async function req<T>(url: string, init?: RequestInit, route?: string): Promise<T> {
  const asked = {
    /* this client composes frames itself, so answers carry their source */
    headers: { 'Content-Type': 'application/json', [COMPOSES_HEADER]: '1' },
    ...init,
  }
  const res = await reportedFetch(url, asked, route)
  if (!res.ok) throw new ApiError(res.status, await res.text(), retryAfterOf(res))
  return res.status === 204 ? (undefined as T) : res.json()
}

type CallInput<Key extends ApiRouteKey> = RouteInput<Key> & Pick<RequestInit, 'signal'>
type Sent = { body?: unknown; file?: Blob; signal?: AbortSignal }

/** Call a route by its key in shared/api, which types the path's parameters, the body, the query
 *  and the answer. Only types are imported from there: the schemas are the server's to check, and
 *  would bring zod into the bundle. */
export function call<Key extends ApiRouteKey>(
  key: Key,
  ...[input]: object extends CallInput<Key> ? [input?: CallInput<Key>] : [input: CallInput<Key>]
): Promise<RouteAnswer<Key>> {
  const { body, file, signal } = (input ?? {}) as Sent
  const [method, path] = key.split(' ') as [string, string]
  const init = { method, signal, ...(file ? fileBody(file) : body !== undefined && { body: JSON.stringify(body) }) }
  return req(urlOf(key, input ?? ({} as RouteInput<Key>)), init, path.replace(/:\w+/g, ':id'))
}

/** A file goes as its bytes, its name in a header beside them. */
function fileBody(file: Blob): RequestInit {
  const name = file instanceof File && { 'X-File-Name': encodeURIComponent(file.name) }
  return { body: file, headers: { 'Content-Type': file.type || 'application/octet-stream', ...name } }
}

/** Save a frame. A large one the server sent as its source goes back without the instances the
 *  edit left alone (shared/compactSave.ts), unless the server asks for all of it. */
async function patchFrame(id: string, body: RouteBody<'PATCH /api/frames/:id'>): Promise<Frame> {
  const send = async (sent?: object) => {
    const saved = await call('PATCH /api/frames/:id', { id, body: { ...body, ...sent } })
    if (!('htmlEdit' in saved)) return saved
    const { htmlEdit, ...frame } = saved
    return { ...frame, html: editedHtml(body.html!, htmlEdit) }
  }
  const { html, requestId } = body
  const { references } = editorSession()
  const held = html === undefined || requestId ? undefined : references.get(id)
  const compact = held && compactSave(held, html!)
  if (!compact) return send()
  try {
    return await send(compact)
  } catch (error) {
    if (!(error instanceof ApiError) || error.body.error !== SEND_WHOLE) throw error
    if (references.get(id) === held) references.delete(id)
    return send()
  }
}

/** `fetch` for the app's own API: a call the server failed (5xx) or that got no answer is
 *  reported to analytics (src/lib/apiFailures.ts) on its way to the caller, who sees the
 *  response or the rejection exactly as `fetch` gave it. */
export async function reportedFetch(url: string, init: RequestInit, route?: string): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { ...init, ...keptAlive(init.body) })
  } catch (error) {
    reportNetworkFailure(init.method, route ?? routeOf(url), error)
    throw error
  }
  if (!res.ok) reportFailedResponse(init.method, route ?? routeOf(url), res)
  return res
}

function retryAfterOf(res: Response): number | undefined {
  const header = res.headers.get('Retry-After')
  const seconds = header === null || header.trim() === '' ? NaN : Number(header)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

/** How often a write the server answers 503 to is sent in all, and the longest wait between two tries. An edit sent
 *  under its request id has its canvas's actor to wait for; any other, a canvas that keeps changing. */
const RETRY = { underRequestId: 3, whileBusy: 5, maxWaitS: 10 }

/** Send a write again, after `Retry-After`, while the server answers it with a 503 it may be sent again after, and
 *  nothing newer has taken its place (`stands`). A page that is left sends it at once. */
async function sendAgain<T>(
  send: () => Promise<T>,
  tries: number,
  may: (busy: ApiError) => boolean,
  stands = () => true,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send()
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 503 && may(error)) || attempt >= tries) throw error
      const waitS = Math.min(RETRY.maxWaitS, error.retryAfterS ?? 1)
      await untilLeaving(new Promise((resolve) => setTimeout(resolve, waitS * 1000)))
      if (!stands()) throw error
    }
  }
}

/** An edit sent through the app API under the request id it was sent to the actor with: an edit the actor committed
 *  meanwhile is answered as committed, never written twice, so a caller hears no failure for an edit that landed. */
const sendUnderRequestId = <T>(send: () => Promise<T>) => sendAgain(send, RETRY.underRequestId, () => true)

/** A write the server had no time for (`RetryLaterError`, server/lib/retryLater.ts). The `Retry-After` is what says that
 *  nothing was written: a 503 without one may come from a proxy, after the write landed. */
const sendWhileBusy = <T>(send: () => Promise<T>, stands?: () => boolean) =>
  sendAgain(send, RETRY.whileBusy, ({ retryAfterS }) => retryAfterS !== undefined, stands)

export const api = {
  listWebhooks: () => call('GET /api/webhooks'),
  createWebhook: (input: RouteBody<'POST /api/webhooks'>) => call('POST /api/webhooks', { body: input }),
  updateWebhook: (id: string, patch: RouteBody<'PATCH /api/webhooks/:id'>) =>
    call('PATCH /api/webhooks/:id', { id, body: patch }),
  deleteWebhook: (id: string) => call('DELETE /api/webhooks/:id', { id }),
  rotateWebhookSecret: (id: string) => call('POST /api/webhooks/:id/rotate', { id }),
  testWebhook: (id: string) => call('POST /api/webhooks/:id/test', { id }),
  /* font libraries: a workspace's with an id, the signed-in person's without */
  listFonts: (workspaceId?: string) => call('GET /api/fonts', { query: { workspace: workspaceId } }),
  uploadFont: (file: File, workspaceId?: string) =>
    call('POST /api/fonts', { file, query: { workspace: workspaceId } }),
  deleteFont: (id: string) => call('DELETE /api/fonts/:id', { id }),
  /* the profile photo: raw bytes in, the face's URL out */
  uploadAvatar: (file: File) => call('POST /api/me/avatar', { file }),
  removeAvatar: () => call('DELETE /api/me/avatar'),
  canvasFonts: (id: string) => call('GET /api/canvases/:id/fonts', { id }),
  /** custom agents: a workspace's, or without one the signed-in person's own */
  listCustomAgents: (workspaceId?: string) => call('GET /api/agents', { query: { workspace: workspaceId } }),
  createCustomAgent: (input: RouteBody<'POST /api/agents'>, workspaceId?: string) =>
    call('POST /api/agents', { body: input, query: { workspace: workspaceId } }),
  updateCustomAgent: (handle: string, patch: RouteBody<'PATCH /api/agents/:handle'>, workspaceId?: string) =>
    call('PATCH /api/agents/:handle', { handle, body: patch, query: { workspace: workspaceId } }),
  deleteCustomAgent: (handle: string, workspaceId?: string) =>
    call('DELETE /api/agents/:handle', { handle, query: { workspace: workspaceId } }),
  /** skills: a workspace's, or without one the signed-in person's own */
  listSkills: (workspaceId?: string) => call('GET /api/skills', { query: { workspace: workspaceId } }),
  /** The skills a request on this canvas can name (handle and description
   *  only), and the scope this viewer may add one to. */
  canvasSkills: (id: string) => call('GET /api/canvases/:id/skills', { id }),
  createSkill: (input: RouteBody<'POST /api/skills'>, workspaceId?: string) =>
    call('POST /api/skills', { body: input, query: { workspace: workspaceId } }),
  updateSkill: (handle: string, patch: RouteBody<'PATCH /api/skills/:handle'>, workspaceId?: string) =>
    call('PATCH /api/skills/:handle', { handle, body: patch, query: { workspace: workspaceId } }),
  deleteSkill: (handle: string, workspaceId?: string) =>
    call('DELETE /api/skills/:handle', { handle, query: { workspace: workspaceId } }),
  /** a canvas's team (the built-in agents it has on, then its custom ones) */
  canvasTeam: (id: string) => call('GET /api/canvases/:id/agents', { id }),
  listBuiltInAgents: (workspaceId?: string) => call('GET /api/agents/builtin', { query: { workspace: workspaceId } }),
  updateBuiltInAgent: (id: string, patch: RouteBody<'PATCH /api/agents/builtin/:id'>, workspaceId?: string) =>
    call('PATCH /api/agents/builtin/:id', { id, body: patch, query: { workspace: workspaceId } }),
  resetBuiltInAgent: (id: string, workspaceId?: string) =>
    call('DELETE /api/agents/builtin/:id', { id, query: { workspace: workspaceId } }),
  notificationSettings: () => call('GET /api/notifications'),
  setNotificationPrefs: (prefs: NotificationPrefs) => call('PUT /api/notifications', { body: prefs }),
  sendProductFeedback: (feedback: ProductFeedbackInput) => call('POST /api/product-feedback', { body: feedback }),
  onboarding: () => call('GET /api/me/onboarding'),
  saveOnboarding: (answers: OnboardingAnswers) => call('PUT /api/me/onboarding', { body: answers }),
  imageDescriptions: () => call('GET /api/image-descriptions'),
  setImageDescriptions: (mode: ImageDescriptionMode) => call('PUT /api/image-descriptions', { body: { mode } }),
  localAgent: () => call('GET /api/local-agent'),
  setLocalAgent: (preference: LocalAgentPreference) => call('PUT /api/local-agent', { body: preference }),
  /** `agents`: what this desktop can run right now */
  pollLocalAgent: (deviceId: string, agents: LocalAgentKind[]) =>
    call('POST /api/local-agent/poll', { body: { deviceId, agents } }),
  cliAgents: () => call('GET /api/local-agent/cli'),
  /** Changes only what is given; the rest stays as the account has it. */
  setCliAgent: (agent: CliAgentId, preference: RouteBody<'PUT /api/local-agent/cli/:agent'>) =>
    call('PUT /api/local-agent/cli/:agent', { agent, body: preference }),
  finishLocalAgent: (id: string, deviceId: string, result: LocalAgentResult) =>
    call('POST /api/local-agent/finish/:id', { id, body: { deviceId, ...result } }),
  stopLocalAgent: () => call('POST /api/local-agent/stop'),
  async workingCanvases(ids: string[]) {
    const working: string[] = []
    for (let i = 0; i < ids.length; i += 100) {
      working.push(
        ...(await call('POST /api/desktop/working-canvases', { body: { canvasIds: ids.slice(i, i + 100) } })),
      )
    }
    return working
  },
  listCanvases: () => call('GET /api/canvases'),
  getCanvas: (id: string) => call('GET /api/canvases/:id', { id }),
  deleteCanvas: (id: string) => call('DELETE /api/canvases/:id', { id }),
  homeActivity: () => call('GET /api/home/activity'),
  canvasActivity: (id: string) => call('GET /api/canvases/:id/activity', { id }),
  createCanvas: (name: string, workspaceId?: string, folderId?: string) =>
    call('POST /api/canvases', { body: { name, workspaceId, folderId } }),
  moveCanvas: (id: string, workspaceId: string | null) =>
    call('PUT /api/canvases/:id/workspace', { id, body: { workspaceId } }),
  moveCanvasToFolder: (id: string, folderId: string | null) =>
    call('PUT /api/canvases/:id/folder', { id, body: { folderId } }),
  duplicateCanvas: (id: string) => call('POST /api/canvases/:id/duplicate', { id }),
  claimCanvas: (id: string) => call('POST /api/canvases/:id/claim', { id }),
  setCanvasThumbnail: (id: string, frameId: string | null) =>
    call('PUT /api/canvases/:id/thumbnail', { id, body: { frameId } }),
  renameCanvas: (id: string, name: string) => call('PATCH /api/canvases/:id', { id, body: { name, actor: actor() } }),
  setLinkAccess: (id: string, linkAccess: LinkAccess) => call('PATCH /api/canvases/:id', { id, body: { linkAccess } }),
  publishCanvas: (id: string, listing: RouteBody<'PUT /api/canvases/:id/publish'>) =>
    call('PUT /api/canvases/:id/publish', { id, body: listing }),
  unpublishCanvas: (id: string) => call('DELETE /api/canvases/:id/publish', { id }),
  listCommunity: () => call('GET /api/community'),
  communityComponents: (canvasId: string, listing: string) =>
    call('GET /api/canvases/:id/community-components/:listing', { id: canvasId, listing }),
  communityPreview: (listing: string, componentId: string) =>
    call('GET /api/community/:id/components/:componentId/preview', { id: listing, componentId }),
  copyCommunityComponents: (canvasId: string, listing: string, selected: string[], version: string) =>
    call('POST /api/canvases/:id/community-components/:listing', {
      id: canvasId,
      listing,
      body: { selected, version },
    }),
  copyCommunityCanvas: (id: string) => call('POST /api/community/:id/copy', { id }),
  /* collaborators: the owner plus invited members */
  listMembers: (canvasId: string) => call('GET /api/canvases/:id/members', { id: canvasId }),
  inviteMember: (canvasId: string, email: string, role: CanvasRole = 'edit') =>
    call('POST /api/canvases/:id/members', { id: canvasId, body: { email, role } }),
  setMemberRole: (canvasId: string, userId: string, role: CanvasRole) =>
    call('PATCH /api/canvases/:id/members/:userId', { id: canvasId, userId, body: { role } }),
  removeMember: (canvasId: string, userId: string) =>
    call('DELETE /api/canvases/:id/members/:userId', { id: canvasId, userId }),
  /* design-sync keys for the embeddable snippet */
  listSyncKeys: (canvasId: string) => call('GET /api/canvases/:id/sync-keys', { id: canvasId }),
  createSyncKey: (canvasId: string, name: string) =>
    call('POST /api/canvases/:id/sync-keys', { id: canvasId, body: { name } }),
  deleteSyncKey: (canvasId: string, keyId: string) =>
    call('DELETE /api/canvases/:id/sync-keys/:keyId', { id: canvasId, keyId }),
  syncFlow: (canvasId: string) => call('GET /api/canvases/:id/sync-flow', { id: canvasId }),
  /* agent keys: bearer credentials for headless MCP clients */
  listAgentKeys: () => call('GET /api/agent-keys'),
  createAgentKey: (name: string) => call('POST /api/agent-keys', { body: { name } }),
  deleteAgentKey: (keyId: string) => call('DELETE /api/agent-keys/:id', { id: keyId }),
  listMcpConnections: () => call('GET /api/mcp-connections'),
  disconnectMcpClient: (clientId: string) => call('DELETE /api/mcp-connections/:clientId', { clientId }),
  /* GitHub repos connected as import sources */
  listGithubConnections: (canvasId: string) => call('GET /api/canvases/:id/github', { id: canvasId }),
  connectGithub: (canvasId: string, input: RouteBody<'POST /api/canvases/:id/github'>) =>
    call('POST /api/canvases/:id/github', { id: canvasId, body: input }),
  githubAppInfo: () => call('GET /api/github/app'),
  startGithubInstall: (canvasId: string) => call('POST /api/canvases/:id/github/app/start', { id: canvasId }),
  listInstallationRepos: (canvasId: string, pass: string) =>
    call('GET /api/canvases/:id/github/app/repos', { id: canvasId, query: { pass } }),
  deleteGithubConnection: (canvasId: string, connId: string) =>
    call('DELETE /api/canvases/:id/github/:connId', { id: canvasId, connId }),
  analyzeGithub: (canvasId: string, connId: string) =>
    call('POST /api/canvases/:id/github/:connId/analyze', { id: canvasId, connId }),
  importGithubScreens: (canvasId: string, connId: string, screens: RepoScreen[], designSystem = true) =>
    call('POST /api/canvases/:id/github/:connId/import', {
      id: canvasId,
      connId,
      body: { screens, design_system: designSystem },
    }),
  guidelineHistory: (canvasId: string, name: string) =>
    call('GET /api/canvases/:id/guidelines/:name/history', { id: canvasId, name }),
  /* empty markdown deletes the guide; title is the pretty display name */
  setGuideline: (canvasId: string, name: string, markdown: string, title?: string) =>
    call('PUT /api/canvases/:id/guidelines/:name', { id: canvasId, name, body: { markdown, title } }),
  /* design tokens */
  createTokens: (canvasId: string, tokens: DesignTokenInput[]) =>
    sendWhileBusy(() => call('POST /api/canvases/:id/tokens', { id: canvasId, body: { tokens } })),
  setToken: (canvasId: string, name: string, edit: RouteBody<'PUT /api/canvases/:id/tokens/:name'>) =>
    sendWhileBusy(() => call('PUT /api/canvases/:id/tokens/:name', { id: canvasId, name, body: edit })),
  setTokenThemes: (canvasId: string, themes: string[], renames?: ThemeRename[]) =>
    sendWhileBusy(() => call('PUT /api/canvases/:id/token-themes', { id: canvasId, body: { themes, renames } })),
  deleteToken: (canvasId: string, name: string) =>
    sendWhileBusy(() => call('DELETE /api/canvases/:id/tokens/:name', { id: canvasId, name })),
  /* design memory */
  setDecisionCapture: (canvasId: string, enabled: boolean) =>
    call('PUT /api/canvases/:id/decision-capture', { id: canvasId, body: { enabled } }),
  deleteDecision: (canvasId: string, decisionId: string) =>
    call('DELETE /api/canvases/:id/decisions/:decisionId', { id: canvasId, decisionId }),
  resolveProposal: (canvasId: string, pid: string, accept: boolean) =>
    call('POST /api/canvases/:id/proposals/:pid', { id: canvasId, pid, body: { accept } }),
  /* raw image bytes -> permanent /a/ URL (plan limit and type checked server-side) */
  uploadAsset: (canvasId: string, file: Blob) =>
    call('POST /api/canvases/:id/assets', { id: canvasId, file }).catch((error: unknown) => {
      if (!(error instanceof ApiError)) throw error
      throw new Error(error.status === 413 ? 'image exceeds the 100 MB limit' : errorMessage(error, error.message))
    }),
  setPages: (canvasId: string, pages: CanvasPageInfo[], expectedPages: CanvasPageInfo[]) =>
    call('PUT /api/canvases/:id/pages', { id: canvasId, body: { pages, expectedPages } }),
  setFlowStart: (canvasId: string, pageId: string, frameId: string | null) =>
    call('PUT /api/canvases/:id/pages/:pageId/flow-start', { id: canvasId, pageId, body: { frameId } }),
  setPageBackground: (canvasId: string, pageId: string, color: string | null) =>
    call('PUT /api/canvases/:id/pages/:pageId/background', { id: canvasId, pageId, body: { color } }),
  putGuide: (canvasId: string, { id: guideId, pageId, axis, at }: CanvasGuide) =>
    call('PUT /api/canvases/:id/guides/:guideId', { id: canvasId, guideId, body: { pageId, axis, at } }),
  /* print: the canvas's color map, the colors frames use, the CMYK profiles */
  printColors: (canvasId: string, frameIds: readonly string[]) =>
    call('GET /api/canvases/:id/print-colors', { id: canvasId, query: { frames: frameIds.join(',') } }),
  setPrintColors: (canvasId: string, colors: PrintColor[], signal: AbortSignal) =>
    call('PUT /api/canvases/:id/print-colors', { id: canvasId, body: { colors }, signal }),
  printProfiles: () => call('GET /api/print/profiles'),
  deleteGuide: (canvasId: string, guideId: string) =>
    call('DELETE /api/canvases/:id/guides/:guideId', { id: canvasId, guideId }),
  /** The frames of a large page come without their HTML: it is read when the page is shown. */
  duplicatePage: (canvasId: string, pageId: string) =>
    call('POST /api/canvases/:id/pages/:pageId/duplicate', {
      id: canvasId,
      pageId,
      body: { pagesOnDemand: true },
    }),
  createFrame: (id: string, input: Partial<Frame> & { name: string }) => {
    const body = {
      pageId: useStore.getState().canvas?.id === id ? (useStore.getState().activePageId ?? undefined) : undefined,
      ...input,
      ...(typeof input.html === 'string' ? { html: frameSource(input.html) } : {}),
      actor: actor(),
    }
    return sendWhileBusy(() => call('POST /api/canvases/:id/frames', { id, body }))
  },
  updateFrame: async (
    frameId: string,
    patch: Partial<Frame>,
    expectedUpdatedAt?: number,
    after?: Promise<void>,
    made: MadeSave = madeSave(frameId),
  ) => {
    /* HTML made from a frame whose page this browser has not read (or holds
       stale) would save a blank or old design over the real one */
    if (patch.html !== undefined && !made.ready) {
      /* the frame is only read again once it holds no edit that is still to be saved */
      dropLocalHtml(frameId)
      throw new Error('This page is still loading; try again in a moment.')
    }
    const finish = ['html', 'width', 'height'].some((key) => key in patch) ? beginFrameSave(frameId) : () => {}
    /* no read from the canvas's actor is laid over this frame until the edit's answer is in */
    const settled = beginLocalEdit(frameId)
    /* only ever a frame's source leaves this browser: on a canvas on an actor the edit
       is stored as sent, with no server pass to take composed blocks out again */
    const sent = patch.html === undefined ? patch : { ...patch, html: frameSource(patch.html) }
    const turn = made.turn ?? (patch.html === undefined ? undefined : takeTurn(frameId, true))
    const versions: number[] = []
    try {
      /* canvas-actors: on a canvas on an actor the edit goes straight there;
         if that fails, the app API below saves it the usual way */
      /* `requestId`: an edit sent to the actor whose answer was lost; on a canvas the actor
         writes, the server hands it to the actor under that id, which answers one it already
         committed as committed rather than writing it twice */
      const save = (fields: Partial<Frame>, against: number | undefined, requestId?: string) =>
        patchFrame(frameId, {
          ...fields,
          expectedUpdatedAt: against,
          actor: actor(),
          ...(requestId ? { requestId } : {}),
        })
      const { canvas, overtaken } = made
      if (after) await after
      if (turn?.ready) await turn.ready
      const against = () => expectedUpdatedAt ?? overtaken()
      /* a page that is left opens no socket any more, and its requests outlive it */
      if (canvas?.frameStore === 'actor' && actorTakes(sent) && !isLeaving()) {
        const edited = await editOnActor(
          canvas.id,
          frameId,
          sent,
          (error, requestId, ifUpdatedAt) => {
            console.warn('[canvas actors] direct edit failed; saving through the app', error)
            return sendUnderRequestId(() => save(sent, ifUpdatedAt, requestId))
          },
          /* a frame moves or gets its name whatever others have changed in it since */
          sent.html === undefined ? () => expectedUpdatedAt : against,
        ).catch((error: unknown) => {
          /* refused as the app API refuses a save the frame moved past: the same 409, with
             the frame as it stands (left out when the actor could not read it whole), so every
             caller handles it as it does that one */
          if (error instanceof EditConflict) {
            const frame = error.frame?.html === undefined ? undefined : error.frame
            throw new ApiError(409, JSON.stringify({ error: error.message, ...(frame ? { frame } : {}) }))
          }
          throw error
        })
        /* on a canvas whose frames this browser reads from the actor, the HTML it holds is this */
        noteOwnEdit(edited)
        versions.push(edited.updatedAt)
        turn?.done('saved')
        if (edited.html !== undefined) return edited as Frame
        /* the actor could not read the frame back: the HTML this browser sent, else the copy
           it holds, else none (the frame stays unloaded); never an empty document. The room
           brings the frame as stored */
        const html = sent.html ?? useStore.getState().canvas?.frames.find((frame) => frame.id === frameId)?.html
        return (html === undefined ? edited : { ...edited, html }) as Frame
      }
      const saved = await saveInOrder<Partial<Frame>, Frame>(
        frameId,
        sent,
        expectedUpdatedAt,
        sendWhileBusy,
        (fields) => save(fields, against()),
      )
      versions.push(saved.updatedAt)
      turn?.done('saved')
      return saved
    } catch (error) {
      if (!isConflict(error)) turn?.done('failed')
      throw error
    } finally {
      turn?.done()
      finish()
      settled(...versions)
    }
  },
  /** One element of a frame, by its `data-doop-id`: `html` in place of what it says, with `was` only while it says that.
   *  `at` is where it gets the id, in the frame as it was read at `version`, while nothing carries it there yet. */
  saveElement: (
    frameId: string,
    elementId: string,
    save: Omit<RouteBody<'PATCH /api/frames/:id/elements/:elementId'>, 'actor'>,
  ) =>
    sendWhileBusy(() =>
      call('PATCH /api/frames/:id/elements/:elementId', {
        id: frameId,
        elementId,
        body: { ...save, actor: actor() },
      }),
    ),
  components: (canvasId: string) => call('GET /api/canvases/:id/components', { id: canvasId }),
  componentPreview: (canvasId: string, componentId: string) =>
    call('GET /api/canvases/:id/components/:componentId/preview', {
      id: canvasId,
      componentId,
      query: { thumbnail: '1' },
    }),
  componentLibraries: (canvasId: string, publishedOnly = false) =>
    call('GET /api/canvases/:id/component-libraries', {
      id: canvasId,
      query: { published: publishedOnly ? '1' : undefined },
    }),
  canvasLibrary: (canvasId: string, summary = false) =>
    call('GET /api/canvases/:id/library', { id: canvasId, query: { summary: summary ? '1' : undefined } }),
  publishLibrary: (canvasId: string, components?: string[]) =>
    call('POST /api/canvases/:id/library/publish', { id: canvasId, body: { components } }),
  unpublishLibrary: (canvasId: string, components?: string[]) =>
    call('DELETE /api/canvases/:id/library', { id: canvasId, body: { components } }),
  /** a published component as its library last published it, before this canvas uses it */
  libraryPreview: (canvasId: string, library: string, componentId: string) =>
    call('GET /api/canvases/:id/components/:componentId/preview', {
      id: canvasId,
      componentId,
      query: { thumbnail: '1', library },
    }),
  updateLibraryEverywhere: (canvasId: string) =>
    call('POST /api/canvases/:id/library/update-consumers', { id: canvasId }),
  workspaceLibraries: (workspaceId: string) => call('GET /api/workspaces/:id/libraries', { id: workspaceId }),
  /** `stands`: is the element still where `element` says? */
  createComponent: (canvasId: string, body: RouteBody<'POST /api/canvases/:id/components'>, stands: () => boolean) =>
    sendWhileBusy(() => call('POST /api/canvases/:id/components', { id: canvasId, body }), stands),
  updateComponent: (
    canvasId: string,
    componentId: string,
    body: RouteBody<'PATCH /api/canvases/:id/components/:componentId'>,
  ) => call('PATCH /api/canvases/:id/components/:componentId', { id: canvasId, componentId, body }),
  deleteComponent: (canvasId: string, componentId: string) =>
    call('DELETE /api/canvases/:id/components/:componentId', { id: canvasId, componentId }),
  /** bring a deleted component back (`restoreComponent` below puts one back to an earlier revision) */
  undeleteComponent: (canvasId: string, componentId: string) =>
    sendWhileBusy(() => call('POST /api/canvases/:id/components/:componentId/undelete', { id: canvasId, componentId })),
  restoreComponent: (canvasId: string, componentId: string, rev: number) =>
    call('POST /api/canvases/:id/components/:componentId/restore', { id: canvasId, componentId, body: { rev } }),
  importComponent: (canvasId: string, sourceCanvasId: string, component: string) =>
    call('POST /api/canvases/:id/components/import', { id: canvasId, body: { sourceCanvasId, component } }),
  componentRevisions: (canvasId: string, componentId: string) =>
    call('GET /api/canvases/:id/components/:componentId/revisions', { id: canvasId, componentId }),
  syncComponent: (canvasId: string, componentId: string) =>
    call('POST /api/canvases/:id/components/:componentId/sync', { id: canvasId, componentId }),
  /** `stands`: is the target still where `target` says? */
  insertInstance: (id: string, body: RouteBody<'POST /api/frames/:id/instances'>, stands?: () => boolean) =>
    sendWhileBusy(() => call('POST /api/frames/:id/instances', { id, body }), stands),
  editProperty: (command: PropertyCommand, fullFrame = false) =>
    call('PATCH /api/frames/:id/component-property', {
      id: command.frameId,
      body: {
        command,
        includeFrame: true,
        framePatch: fullFrame ? undefined : 1,
        actor: { clientId: editorSession().instanceEditClientId },
      },
    }),
  /* the edits of a visit wait for each other (src/lib/instanceEdits.ts), and one sent again after it could undo an edit
     of the next */
  changeInstances: (id: string, changes: InstanceChange[]) => {
    const visit = editorSession()
    const body = { changes, actor: { clientId: visit.instanceEditClientId } }
    return sendWhileBusy(
      () => call('PATCH /api/frames/:id/instances', { id, body }),
      () => !visit.disposed,
    )
  },
  restackFrames: (id: string, frames: StackWrite[]) => call('PUT /api/canvases/:id/stack', { id, body: { frames } }),
  deleteFrame: (id: string, expectedUpdatedAt?: number) =>
    call('DELETE /api/frames/:id', { id, body: { expectedUpdatedAt, actor: actor() } }),
  setFrameStatus: (id: string, statusId: string, expectedUpdatedAt: number) =>
    call('PUT /api/frames/:id/approval', { id, body: { statusId, expectedUpdatedAt } }),
  canvasFrameStatuses: (id: string) => call('GET /api/canvases/:id/frame-statuses', { id }),
  frameVersions: (id: string) => call('GET /api/frames/:id/versions', { id }),
  frameVersion: (id: string, versionId: string) => call('GET /api/frames/:id/versions/:versionId', { id, versionId }),
  restoreFrameVersion: (id: string, versionId: string) =>
    sendWhileBusy(() =>
      call('POST /api/frames/:id/versions/:versionId/restore', { id, versionId, body: { actor: actor() } }),
    ),
  sendTaskFeedback: (taskId: string, text: string) =>
    call('POST /api/tasks/:id/feedback', { id: taskId, body: { text } }),
  importPage: (canvasId: string, url: string) =>
    call('POST /api/canvases/:id/import', { id: canvasId, body: { url } }) as Promise<Frame>,
  discoverSitePages: (canvasId: string, url: string) =>
    call('POST /api/canvases/:id/import/discover', { id: canvasId, body: { url } }),
  importSitePages: (canvasId: string, urls: string[]) =>
    call('POST /api/canvases/:id/import', { id: canvasId, body: { urls } }) as Promise<WebsiteImportResult>,
  agentAllowance: () => call('GET /api/agent-allowance'),
  /** the connections the composer may send a task to */
  agentRunners: () => call('GET /api/agent-runners'),
  /** which connection comments, @mentions and automations run on */
  setDefaultRunner: (provider: RunnerProvider) => call('PUT /api/agent-runners/default', { body: { provider } }),
  modelAccounts: () => call('GET /api/model-account'),
  agentModels: (kind: ModelAccountKind) => call('GET /api/model-account/models', { query: { kind } }),
  chatgptAuthorize: () => call('POST /api/model-account/chatgpt/authorize'),
  startDeviceAuth: () => call('POST /api/model-account/chatgpt/device'),
  deviceAuthStatus: () => call('GET /api/model-account/chatgpt/device'),
  cancelDeviceAuth: () => call('DELETE /api/model-account/chatgpt/device'),
  connectChatgpt: (redirect: string) => call('POST /api/model-account/chatgpt', { body: { redirect } }),
  mistralSubAuthorize: () => call('POST /api/model-account/mistral-sub/authorize'),
  connectMistralSub: (redirect: string) => call('POST /api/model-account/mistral-sub', { body: { redirect } }),
  /** connect a provider with its API key, or replace the key it has */
  connectModelKey: (kind: ModelKeyKind, apiKey: string) =>
    call(`POST /api/model-account/${kind}`, { body: { apiKey } }),
  disconnectModelAccount: (kind: ModelAccountKind) => call('DELETE /api/model-account/:kind', { kind }),
  setModelAccount: (kind: ModelAccountKind, change: RouteBody<'PATCH /api/model-account/:kind'>) =>
    call('PATCH /api/model-account/:kind', { kind, body: change }),
  addCustomProvider: (input: CustomProviderInput) => call('POST /api/custom-providers', { body: input }),
  updateCustomProvider: (kind: CustomProviderKind, input: CustomProviderInput) =>
    call('PUT /api/custom-providers/:kind', { kind, body: input }),
  /** the endpoint's own model ids; `kind` lets an edit use the stored key */
  discoverCustomModels: (input: RouteBody<'POST /api/custom-providers/models'>) =>
    call('POST /api/custom-providers/models', { body: input }),
  /** one turn that must call a tool, on `model` */
  testCustomProvider: (input: RouteBody<'POST /api/custom-providers/test'>) =>
    call('POST /api/custom-providers/test', { body: input }),
  imageModels: () => call('GET /api/image-model'),
  setImageModel: (model: string) => call('PUT /api/image-model', { body: { model } }),
  addCard: (
    canvasId: string,
    title: string,
    agents: string[],
    attachments?: string[],
    scope?: CardScope,
    runner?: RunnerPick,
  ) =>
    call('POST /api/canvases/:id/cards', {
      id: canvasId,
      body: { title, agents, attachments, scope, runner, requestId: nanoid() },
    }),
  completeCard: (canvasId: string, cardId: string) =>
    call('POST /api/canvases/:canvasId/cards/:id/done', { canvasId, id: cardId }),
  retryCard: (canvasId: string, cardId: string) =>
    call('POST /api/canvases/:canvasId/cards/:id/retry', { canvasId, id: cardId, body: { requestId: nanoid() } }),
  stopCard: (canvasId: string, cardId: string) =>
    call('POST /api/canvases/:canvasId/cards/:id/stop', { canvasId, id: cardId }),
  /** a comment on an element or, with neither a selector nor an id, on the frame at the point */
  addComment: (frameId: string, input: RouteBody<'POST /api/frames/:id/comments'>) =>
    sendWhileBusy(() => call('POST /api/frames/:id/comments', { id: frameId, body: input })),
  ensureElementId: (frameId: string, selector: string, snippet?: string) =>
    sendWhileBusy(() => call('POST /api/frames/:id/element-id', { id: frameId, body: { selector, snippet } })),
  addCanvasComment: (canvasId: string, input: RouteBody<'POST /api/canvases/:id/comments'>) =>
    call('POST /api/canvases/:id/comments', { id: canvasId, body: input }),
  /** `mentions`: the people picked from the @ list, for names several share */
  replyComment: (commentId: string, text: string, mentions: string[] = []) =>
    call('POST /api/comments/:id/replies', { id: commentId, body: { text, mentions } }),
  editComment: ({ id, editedAt }: ElementComment, text: string) =>
    call('PATCH /api/comments/:id', { id, body: { text, editedAt } }),
  resolveComment: (commentId: string) => call('POST /api/comments/:id/resolve', { id: commentId }),
  /** who a comment on this canvas may @mention: owner, members, workspace members */
  canvasPeople: (canvasId: string) => call('GET /api/canvases/:id/people', { id: canvasId }),
  /** re-pin a thread (its root or any reply names it) where its pin was dropped, unless it has moved on (`stands`)
   *  by the time the server can take it */
  moveComment: (commentId: string, anchor: CommentAnchorInput, stands: () => boolean) =>
    sendWhileBusy(() => call('PATCH /api/comments/:id/anchor', { id: commentId, body: anchor }), stands),
  retryComment: (commentId: string) => call('POST /api/comments/:id/retry', { id: commentId }),
  retryTaskFeedback: (feedbackId: string) => call('POST /api/feedback/:id/retry', { id: feedbackId }),
  /* automations: scheduled pulls and agent tasks */
  listAutomations: () => call('GET /api/automations'),
  getAutomation: (id: string) => call('GET /api/automations/:id', { id }),
  createAutomation: (input: RouteBody<'POST /api/automations'>) => call('POST /api/automations', { body: input }),
  updateAutomation: (id: string, input: RouteBody<'PATCH /api/automations/:id'>) =>
    call('PATCH /api/automations/:id', { id, body: input }),
  deleteAutomation: (id: string) => call('DELETE /api/automations/:id', { id }),
  runAutomation: (id: string) => call('POST /api/automations/:id/run', { id }),
  listRuns: (id: string, before?: number) => call('GET /api/automations/:id/runs', { id, query: { before } }),
  /* workspaces: the shared, per-seat paid space for a team */
  listWorkspaces: () => call('GET /api/workspaces'),
  createWorkspace: (name: string) => call('POST /api/workspaces', { body: { name } }),
  getWorkspace: (id: string) => call('GET /api/workspaces/:id', { id }),
  updateWorkspace: (id: string, change: RouteBody<'PATCH /api/workspaces/:id'>) =>
    call('PATCH /api/workspaces/:id', { id, body: change }),
  /* the workspace's frame statuses; null goes back to the defaults */
  setWorkspaceFrameStatuses: (id: string, statuses: readonly FrameStatus[] | null) =>
    call('PUT /api/workspaces/:id/frame-statuses', { id, body: { statuses: statuses && [...statuses] } }),
  /* folders: where a workspace's canvases sit, and who sees them */
  listFolders: (workspaceId: string) => call('GET /api/workspaces/:id/folders', { id: workspaceId }),
  createFolder: (workspaceId: string, name: string, parentId: string | null = null) =>
    call('POST /api/workspaces/:id/folders', { id: workspaceId, body: { name, parentId } }),
  getFolder: (workspaceId: string, folderId: string) =>
    call('GET /api/workspaces/:id/folders/:folderId', { id: workspaceId, folderId }),
  updateFolder: (
    workspaceId: string,
    folderId: string,
    change: RouteBody<'PATCH /api/workspaces/:id/folders/:folderId'>,
  ) => call('PATCH /api/workspaces/:id/folders/:folderId', { id: workspaceId, folderId, body: change }),
  deleteFolder: (workspaceId: string, folderId: string) =>
    call('DELETE /api/workspaces/:id/folders/:folderId', { id: workspaceId, folderId }),
  /** share a top-level folder with a person or group at `role`; null stops sharing it with them */
  setFolderGrant: (
    workspaceId: string,
    folderId: string,
    grant: RouteBody<'PUT /api/workspaces/:id/folders/:folderId/grants'>,
  ) => call('PUT /api/workspaces/:id/folders/:folderId/grants', { id: workspaceId, folderId, body: grant }),
  /* user groups: named sets of a workspace's members that folders are shared with */
  listGroups: (workspaceId: string) => call('GET /api/workspaces/:id/groups', { id: workspaceId }),
  createGroup: (workspaceId: string, name: string) =>
    call('POST /api/workspaces/:id/groups', { id: workspaceId, body: { name } }),
  renameGroup: (workspaceId: string, groupId: string, name: string) =>
    call('PATCH /api/workspaces/:id/groups/:groupId', { id: workspaceId, groupId, body: { name } }),
  deleteGroup: (workspaceId: string, groupId: string) =>
    call('DELETE /api/workspaces/:id/groups/:groupId', { id: workspaceId, groupId }),
  addGroupMember: (workspaceId: string, groupId: string, userId: string) =>
    call('PUT /api/workspaces/:id/groups/:groupId/members/:userId', { id: workspaceId, groupId, userId }),
  removeGroupMember: (workspaceId: string, groupId: string, userId: string) =>
    call('DELETE /api/workspaces/:id/groups/:groupId/members/:userId', { id: workspaceId, groupId, userId }),
  setWorkspaceSeats: (id: string, seats: number) =>
    call('PUT /api/workspaces/:id/billing/seats', { id, body: { seats } }),
  deleteWorkspace: (id: string) => call('DELETE /api/workspaces/:id', { id }),
  inviteToWorkspace: (id: string, email: string, role: GivenRole = 'member') =>
    call('POST /api/workspaces/:id/members', { id, body: { email, role } }),
  setWorkspaceRole: (id: string, userId: string, role: GivenRole) =>
    call('PATCH /api/workspaces/:id/members/:userId', { id, userId, body: { role } }),
  removeWorkspaceMember: (id: string, userId: string) =>
    call('DELETE /api/workspaces/:id/members/:userId', { id, userId }),
  revokeWorkspaceInvite: (id: string, inviteId: string) =>
    call('DELETE /api/workspaces/:id/invites/:inviteId', { id, inviteId }),
  /* billing: the catalogue, and the hosted Stripe pages */
  billingPlans: () => call('GET /api/billing/plans'),
  /** `seats` is how many to pay for; the bill never counts fewer than the members */
  workspaceCheckout: (id: string, interval: BillingInterval, seats?: number) =>
    call('POST /api/workspaces/:id/billing/checkout', { id, body: { interval, seats } }),
  workspacePortal: (id: string) => call('POST /api/workspaces/:id/billing/portal', { id }),
  syncWorkspaceBilling: (id: string, sessionId?: string) =>
    call('POST /api/workspaces/:id/billing/sync', { id, body: { sessionId } }),
  /* integrations: per-user connections to outside services */
  integrations: () => call('GET /api/integrations'),
  automationLinearTeams: () => call('GET /api/integrations/linear/teams'),
  disconnectMeta: () => call('DELETE /api/integrations/meta'),
}

/** Instance-admin surface. Every route 404s for non-admins, so a failure here
 *  is indistinguishable from the feature not existing — which is the point. */
export const adminApi = {
  canvases: () => call('GET /api/admin/canvases'),
  instanceSettings: () => call('GET /api/admin/instance-settings'),
  updateInstanceSettings: (patch: InstanceSettingsPatch) => call('PATCH /api/admin/instance-settings', { body: patch }),
  stats: () => call('GET /api/admin/stats'),
  users: () => call('GET /api/admin/users'),
  safetyReports: (after?: string) => call('GET /api/admin/safety-reports', { query: { after } }),
  resolveSafetyReport: (id: string) => call('POST /api/admin/safety-reports/:id/resolve', { id }),
  workspaces: () => call('GET /api/admin/workspaces'),
  /** runs the workspace's own addMember: access, canvas list and seats follow at once */
  addWorkspaceMember: (workspaceId: string, userId: string, role: GivenRole) =>
    call('POST /api/admin/workspaces/:id/members', { id: workspaceId, body: { userId, role } }),
  agentFeedback: ({ kind, q, before }: { kind?: AgentFeedbackKind; q?: string; before?: AdminAgentFeedback }) =>
    call('GET /api/admin/agent-feedback', {
      query: { kind, q: q || undefined, before: before && `${before.at}:${before.id}` },
    }),

  /* better-auth's own endpoints, not ours: they swap the session cookie, so
     every caller reloads afterwards rather than trying to reconcile state. */
  impersonate: (userId: string) =>
    req('/api/auth/admin/impersonate-user', { method: 'POST', body: JSON.stringify({ userId }) }),
  stopImpersonating: () => req('/api/auth/admin/stop-impersonating', { method: 'POST' }),

  /* also better-auth's: banning revokes the user's sessions and blocks
     sign-in; the server refuses their MCP tokens separately */
  ban: (userId: string, banReason?: string) =>
    req('/api/auth/admin/ban-user', { method: 'POST', body: JSON.stringify({ userId, banReason }) }),
  unban: (userId: string) => req('/api/auth/admin/unban-user', { method: 'POST', body: JSON.stringify({ userId }) }),
}
