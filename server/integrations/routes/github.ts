import { geminiCloudWorkerFor } from '../../models/geminiCloudRuns.ts'
import type express from 'express'
import * as actions from '../../canvas/actions.ts'
import * as github from '../github.ts'
import * as githubApp from '../githubApp.ts'
import * as allowance from '../../workspaces/allowance.ts'
import { localAgentKindOf } from '../../../shared/localAgent.ts'
import type { Canvas, GithubImportRunner } from '../../../shared/types.ts'
import { readConnections } from '../../models/agentDefaults.ts'
import { redirect, refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { messageOf } from '../../http/http.ts'
import { localAgentRuns } from '../../models/localAgentRuns.ts'
import { durableCanvas } from '../../http/middleware/gates.ts'
import { loadImportedFrom } from '../../canvas/frames/frameOutlines.ts'
import { takeImportSlot, TOO_MANY_IMPORTS } from '../../imports/routes/imports.ts'

const NOT_CONFIGURED = refuse(400, 'the GitHub App is not configured')
const HANDOFF_EXPIRED = refuse(400, 'the GitHub install handoff expired — connect again')
const NO_CONNECTION = refuse(404, 'connection not found')

const infoOf = (canvas: Canvas, connection: github.GithubConnection) => ({
  ...github.connectionInfo(connection),
  frames: github.importedFrameCount(canvas, connection.id),
})

export function mountGithubRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('GET /api/canvases/:id/github', durableCanvas, async ({ canvas }) => {
    const connections = await github.listConnections(canvas.id)
    if (connections.length) await loadImportedFrom(canvas.id)
    return connections.map((connection) => infoOf(canvas, connection))
  })

  on('POST /api/canvases/:id/github', durableCanvas, async ({ canvas, user, body: { pass, ...input } }) => {
    await loadImportedFrom(canvas.id)
    try {
      /* app mode: a signed pass from the install round-trip stands in for the
         token, binding the GitHub App installation to this canvas */
      const grants = pass === undefined ? undefined : githubApp.redeemInstallPass(pass, canvas.id)
      if (pass !== undefined && !grants) return HANDOFF_EXPIRED
      const made = await github.createConnection({ canvasId: canvas.id, ...input, grants, createdBy: user.id })
      return infoOf(canvas, made)
    } catch (error) {
      return refuse(400, messageOf(error, 'could not connect the repository'))
    }
  })

  /* ---- GitHub App install flow: click Connect on the canvas, pick repos on
     GitHub's install screen, land back on the canvas with a repo picker. The
     signed state/pass pair keeps guessable installation ids from being bound
     to canvases that never started an install (server/integrations/githubApp.ts). */

  on('GET /api/github/app', signedIn, () => ({ enabled: githubApp.appEnabled(), slug: githubApp.appSlug() }))

  on('POST /api/canvases/:id/github/app/start', durableCanvas, ({ canvas, user }) => {
    if (!githubApp.appEnabled()) return NOT_CONFIGURED
    /* authorize first: it finds installations the user already has, so a new
       canvas skips the install screen (see the setup callback) */
    return { url: githubApp.oauthBounceUrl(githubApp.signFindState(canvas.id, user.id)) }
  })

  /* "Add repositories on GitHub" from the repo picker: a plain link the
     picker opens in a new tab, straight to the install screen with a state
     for this canvas, so a fresh install on another account returns here too. */
  on('GET /api/canvases/:id/github/app/install', durableCanvas, ({ canvas, user }) =>
    githubApp.appEnabled()
      ? redirect(githubApp.installUrl(githubApp.signInstallState(canvas.id, user.id)))
      : NOT_CONFIGURED,
  )

  /* GitHub's post-install redirect (the app's callback URL, with "request
     user authorization during installation" on). Verifies the state minted at
     start AND that the OAuth code's user actually owns the installation —
     installation ids are guessable, and without the ownership proof a valid
     state could bind someone else's installation. The same user token lists
     the repos GitHub lets THIS user reach through it (an org installation
     covers more than one member may see); that snapshot is what the pass
     stands for. Then swaps state for the pass and returns to the canvas,
     where the import modal shows the repo picker. */
  on('GET /api/github/app/setup', signedIn, async ({ query }) => {
    const { state: rawState, code, installation_id: installationId } = query
    /* failures land back on the canvas with a visible reason — a silent
       homepage redirect reads as "nothing happened" */
    const fail = (canvasId: string, reason: string) =>
      redirect(`/c/${encodeURIComponent(canvasId)}?ghError=${encodeURIComponent(reason)}`)
    const succeed = (canvasId: string, grants: githubApp.InstallationGrant[]) =>
      redirect(
        `/c/${encodeURIComponent(canvasId)}?ghInstall=${encodeURIComponent(githubApp.issueInstallPass(canvasId, grants))}`,
      )

    /* return leg of Connect's authorize step: the installations this GitHub
       user already has go straight to the repo picker; none, on to install */
    const find = githubApp.verifyFindState(rawState)
    if (find) {
      if (!code) return fail(find.canvasId, 'GitHub authorization was cancelled — connect again when you’re ready')
      try {
        const grants = await githubApp.userAccess(code)
        if (grants?.length) return succeed(find.canvasId, grants)
        if (grants) return redirect(githubApp.installUrl(githubApp.signInstallState(find.canvasId, find.userId)))
      } catch {
        /* fall through to the error redirect */
      }
      return fail(find.canvasId, 'GitHub couldn’t confirm your account — try connecting again')
    }

    /* return leg of the already-installed bounce: the authorize round-trip
       produced the code the configure screen didn't */
    const oauth = githubApp.verifyOauthState(rawState)
    if (oauth) {
      try {
        const grants = await githubApp.userAccess(code, [oauth.installationId])
        if (grants?.length) return succeed(oauth.canvasId, grants)
      } catch {
        /* fall through to the error redirect */
      }
      return fail(oauth.canvasId, 'GitHub couldn’t confirm you own that installation — try connecting again')
    }

    const state = githubApp.verifyInstallState(rawState)
    if (!state) return redirect('/')
    if (!/^\d+$/.test(installationId))
      return fail(state.canvasId, 'GitHub sent no installation back — try connecting again')

    /* app already installed on that account: GitHub showed the configure
       screen and returned WITHOUT an OAuth code — bounce through authorize
       (instant for an already-authorized user) purely to get one */
    if (!code) return redirect(githubApp.oauthBounceUrl(githubApp.signOauthState(state.canvasId, installationId)))

    try {
      const grants = await githubApp.userAccess(code, [installationId])
      if (grants?.length) return succeed(state.canvasId, grants)
    } catch {
      /* fall through to the error redirect */
    }
    return fail(state.canvasId, 'GitHub couldn’t confirm you own that installation — try connecting again')
  })

  on('GET /api/canvases/:id/github/app/repos', durableCanvas, ({ canvas, query }) => {
    const grants = githubApp.redeemInstallPass(query.pass, canvas.id)
    return grants ? githubApp.listReposAcross(grants) : HANDOFF_EXPIRED
  })

  on('DELETE /api/canvases/:id/github/:connId', durableCanvas, async ({ canvas, params }) =>
    (await github.deleteConnection(canvas.id, params.connId)) ? { ok: true } : NO_CONNECTION,
  )

  on('POST /api/canvases/:id/github/:connId/analyze', durableCanvas, async ({ canvas, params }) => {
    const connection = await github.getConnection(canvas.id, params.connId)
    if (!connection) return NO_CONNECTION
    try {
      return await github.analyzeConnection(connection)
    } catch (error) {
      return refuse(400, messageOf(error, 'repository analysis failed'))
    }
  })

  /** Who carries out a repo import's cards, as the import answers it: the Doop
   *  Agent on a model account, the Claude Plan on the person's desktop (online
   *  or not), or the person's own MCP agent, with the client to open it in. */
  async function importRunner(userId: string, outside: boolean): Promise<GithubImportRunner> {
    if (outside) return { kind: 'agent', client: await allowance.latestAgentClient(userId) }
    const { default: provider } = await readConnections(userId)
    const local = localAgentKindOf(provider)
    if (local) return { kind: 'plan', online: localAgentRuns.online(userId, local) }
    return { kind: 'doop' }
  }

  /* one import at a time per repo connection — see the route */
  const connectionLocks = new Map<string, Promise<unknown>>()
  async function withConnectionLock<T>(connectionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = connectionLocks.get(connectionId) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.catch(() => {})
    connectionLocks.set(connectionId, tail)
    try {
      return await run
    } finally {
      if (connectionLocks.get(connectionId) === tail) connectionLocks.delete(connectionId)
    }
  }

  on('POST /api/canvases/:id/github/:connId/import', durableCanvas, async ({ canvas, user, params, body }) => {
    // The pilot owns this user's routing. Reject before analysis, metering or
    // queueing instead of accepting cards that its canvas-only harness cannot run.
    if (geminiCloudWorkerFor(user.id))
      return refuse(
        409,
        'Repository imports are unavailable while the Gemini cloud pilot is selected. Ask your operator to disable the pilot, then select a provider that supports repository imports.',
      )
    const conn = await github.getConnection(canvas.id, params.connId)
    if (!conn) return NO_CONNECTION
    if (!takeImportSlot(user.id)) return TOO_MANY_IMPORTS
    /* design-system-only import is the headline flow now — screens optional */
    const { screens: picked = [], design_system: designSystem } = body
    if (!picked.length && !designSystem)
      return refuse(400, 'pick components or screens, or enable the design-system extraction')
    try {
      /* the selection is resolved against a manifest computed right now — see
         matchSelection for why the client never dictates paths */
      const { screens, rejected } = picked.length
        ? github.matchSelection((await github.analyzeConnection(conn)).screens, picked)
        : { screens: [], rejected: [] }
      const input = { connectionId: conn.id, repo: conn.repo, screens, designSystem }
      /* plan → gate → queue runs one import at a time per connection, so two
         overlapping imports of the same screens cannot both pass the plan and
         both pay while only one queues */
      return await withConnectionLock(conn.id, async () => {
        const queued = async (cards: { id: string }[], outside: boolean, handedOver = 0) => ({
          cards: cards.map((card) => card.id),
          rejected,
          runner: await importRunner(user.id, outside),
          ...(handedOver ? { handedOver } : {}),
        })
        const planned = (await actions.planRepoCards(canvas.id, input)).length
        const waiting = (await actions.waitingOutsideCards(canvas.id, user.id)).some(
          (card) => card.payload?.connectionId === conn.id,
        )
        /* nothing new to queue (all rejected, or already queued) and none
           waiting to hand over costs nothing */
        if (!planned && !waiting) return queued([], false)
        const queue = async (outside?: true) =>
          planned ? actions.addRepoCards(canvas.id, { ...input, outside }, user.name, user.id) : []
        /* the import is the Doop Agent's work, card by card — same gate as a
           prompt: a free task, or the requester's own model account */
        const gate = await allowance.consumeResidentTask(user.id)
        if (gate.ok) {
          /* a plan connected since an import queued for their own agent: the
             cards still waiting go to the Doop Agent now */
          const handedOver = await actions.handRepoCardsToDoop(canvas.id, conn.id, user.id)
          if (!planned) await allowance.refundResidentTask(gate, user.id)
          return queued(await queue(), false, handedOver)
        }
        /* no Doop Agent plan, but an agent of their own over MCP (Claude Code,
           Codex…): the cards wait for it, the server reads the repo for it */
        if (gate.connected) return queued(await queue(true), true)
        return refuse(403, { error: 'resident_limit', used: gate.used, limit: gate.limit, reason: 'repo-import' })
      })
    } catch (error) {
      return refuse(400, messageOf(error, 'import failed'))
    }
  })
}
