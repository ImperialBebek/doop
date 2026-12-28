import { geminiCloudWorkerFor } from '../../models/geminiCloudRuns.ts'
import type express from 'express'
import * as actions from '../../canvas/actions.ts'
import * as github from '../github.ts'
import * as githubApp from '../githubApp.ts'
import * as allowance from '../../workspaces/allowance.ts'
import { localAgentKindOf } from '../../../shared/localAgent.ts'
import type { GithubImportRunner } from '../../../shared/types.ts'
import { readConnections } from '../../models/agentDefaults.ts'
import { localAgentRuns } from '../../models/localAgentRuns.ts'
import { requireDurableCanvas } from '../../http/middleware/canvasAccess.ts'
import { takeImportSlot } from '../../imports/routes/imports.ts'
import { loadCanvas } from '../../http/middleware/canvasLoading.ts'

export function mountGithubRoutes(app: express.Express): void {
  /* ---- GitHub import source: connect a repo, enumerate its screens, land the
     selected ones as frames. Same durable-access rule as sync keys — the
     stored PAT is a standing credential, so link-edit visitors must not be
     able to create or exercise a connection. Tokens never leave the server. */

  app.get('/api/canvases/:id/github', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    const connections = await github.listConnections(c.id)
    res.json(
      connections.map((conn) => ({ ...github.connectionInfo(conn), frames: github.importedFrameCount(c, conn.id) })),
    )
  })

  app.post('/api/canvases/:id/github', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    try {
      /* app mode: a signed pass from the install round-trip stands in for the
         token, binding the GitHub App installation to this canvas */
      let grants: githubApp.InstallationGrant[] | undefined
      if (typeof req.body?.pass === 'string') {
        grants = githubApp.redeemInstallPass(req.body.pass, c.id)
        if (!grants) return res.status(400).json({ error: 'the GitHub install handoff expired — connect again' })
      }
      const conn = await github.createConnection({
        canvasId: c.id,
        repo: String(req.body?.repo ?? ''),
        token: typeof req.body?.token === 'string' ? req.body.token : undefined,
        grants,
        branch: typeof req.body?.branch === 'string' ? req.body.branch : undefined,
        createdBy: req.user!.id,
      })
      res.json({ ...github.connectionInfo(conn), frames: github.importedFrameCount(c, conn.id) })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'could not connect the repository' })
    }
  })

  /* ---- GitHub App install flow: click Connect on the canvas, pick repos on
     GitHub's install screen, land back on the canvas with a repo picker. The
     signed state/pass pair keeps guessable installation ids from being bound
     to canvases that never started an install (server/integrations/githubApp.ts). */

  app.get('/api/github/app', (req, res) => {
    res.json({ enabled: githubApp.appEnabled(), slug: githubApp.appSlug() })
  })

  app.post('/api/canvases/:id/github/app/start', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    if (!githubApp.appEnabled()) return res.status(400).json({ error: 'the GitHub App is not configured' })
    /* authorize first: it finds installations the user already has, so a new
       canvas skips the install screen (see the setup callback) */
    res.json({ url: githubApp.oauthBounceUrl(githubApp.signFindState(c.id, req.user!.id)) })
  })

  /* "Add repositories on GitHub" from the repo picker: a plain link the
     picker opens in a new tab, straight to the install screen with a state
     for this canvas, so a fresh install on another account returns here too. */
  app.get('/api/canvases/:id/github/app/install', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    if (!githubApp.appEnabled()) return res.status(400).json({ error: 'the GitHub App is not configured' })
    res.redirect(githubApp.installUrl(githubApp.signInstallState(c.id, req.user!.id)))
  })

  /* GitHub's post-install redirect (the app's callback URL, with "request
     user authorization during installation" on). Verifies the state minted at
     start AND that the OAuth code's user actually owns the installation —
     installation ids are guessable, and without the ownership proof a valid
     state could bind someone else's installation. The same user token lists
     the repos GitHub lets THIS user reach through it (an org installation
     covers more than one member may see); that snapshot is what the pass
     stands for. Then swaps state for the pass and returns to the canvas,
     where the import modal shows the repo picker. */
  app.get('/api/github/app/setup', async (req, res) => {
    const rawState = String(req.query.state ?? '')
    const code = String(req.query.code ?? '')
    /* failures land back on the canvas with a visible reason — a silent
       homepage redirect reads as "nothing happened" */
    const fail = (canvasId: string, reason: string) =>
      res.redirect(`/c/${encodeURIComponent(canvasId)}?ghError=${encodeURIComponent(reason)}`)
    const succeed = (canvasId: string, grants: githubApp.InstallationGrant[]) =>
      res.redirect(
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
        if (grants) return res.redirect(githubApp.installUrl(githubApp.signInstallState(find.canvasId, find.userId)))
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
    if (!state) return res.redirect('/')
    const installationId = String(req.query.installation_id ?? '')
    if (!/^\d+$/.test(installationId))
      return fail(state.canvasId, 'GitHub sent no installation back — try connecting again')

    /* app already installed on that account: GitHub showed the configure
       screen and returned WITHOUT an OAuth code — bounce through authorize
       (instant for an already-authorized user) purely to get one */
    if (!code) return res.redirect(githubApp.oauthBounceUrl(githubApp.signOauthState(state.canvasId, installationId)))

    try {
      const grants = await githubApp.userAccess(code, [installationId])
      if (grants?.length) return succeed(state.canvasId, grants)
    } catch {
      /* fall through to the error redirect */
    }
    return fail(state.canvasId, 'GitHub couldn’t confirm you own that installation — try connecting again')
  })

  app.get('/api/canvases/:id/github/app/repos', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    const grants = githubApp.redeemInstallPass(String(req.query.pass ?? ''), c.id)
    if (!grants) return res.status(400).json({ error: 'the GitHub install handoff expired — connect again' })
    res.json(githubApp.listReposAcross(grants))
  })

  app.delete('/api/canvases/:id/github/:connId', loadCanvas, async (req, res) => {
    if (!(await requireDurableCanvas(req, res, req.params.id))) return
    if (!(await github.deleteConnection(req.params.id, req.params.connId)))
      return res.status(404).json({ error: 'connection not found' })
    res.json({ ok: true })
  })

  app.post('/api/canvases/:id/github/:connId/analyze', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    const conn = await github.getConnection(c.id, req.params.connId)
    if (!conn) return res.status(404).json({ error: 'connection not found' })
    try {
      res.json(await github.analyzeConnection(conn))
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'repository analysis failed' })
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

  app.post('/api/canvases/:id/github/:connId/import', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    // The pilot owns this user's routing. Reject before analysis, metering or
    // queueing instead of accepting cards that its canvas-only harness cannot run.
    if (geminiCloudWorkerFor(req.user!.id)) {
      return res.status(409).json({
        error:
          'Repository imports are unavailable while the Gemini cloud pilot is selected. Ask your operator to disable the pilot, then select a provider that supports repository imports.',
      })
    }
    const conn = await github.getConnection(c.id, req.params.connId)
    if (!conn) return res.status(404).json({ error: 'connection not found' })
    if (!takeImportSlot(req.user!.id)) return res.status(429).json({ error: 'too many imports — wait a minute' })
    /* design-system-only import is the headline flow now — screens optional */
    const designSystem = req.body?.design_system !== false
    const rawScreens = Array.isArray(req.body?.screens) ? (req.body.screens as unknown[]) : []
    if (!rawScreens.length && !designSystem)
      return res.status(400).json({ error: 'pick components or screens, or enable the design-system extraction' })
    try {
      /* the selection is resolved against a manifest computed right now — see
         matchSelection for why the client never dictates paths */
      const { screens, rejected } = rawScreens.length
        ? github.matchSelection((await github.analyzeConnection(conn)).screens, rawScreens)
        : { screens: [], rejected: [] }
      const input = { connectionId: conn.id, repo: conn.repo, screens, designSystem }
      /* plan → gate → queue runs one import at a time per connection, so two
         overlapping imports of the same screens cannot both pass the plan and
         both pay while only one queues */
      const outcome = await withConnectionLock(conn.id, async () => {
        const planned = (await actions.planRepoCards(c.id, input)).length
        const waiting = (await actions.waitingOutsideCards(c.id, req.user!.id)).some(
          (card) => card.payload?.connectionId === conn.id,
        )
        /* nothing new to queue (all rejected, or already on the board) and none
           waiting to hand over costs nothing */
        if (!planned && !waiting) return { cards: [] as string[] }
        /* the import is the Doop Agent's work, card by card — same gate as a card
           typed on the board: a free task, or the requester's own model account */
        const gate = await allowance.consumeResidentTask(req.user!.id)
        if (gate.ok) {
          /* a plan connected since an import queued for their own agent: the
             cards still waiting go to the Doop Agent now */
          const handedOver = await actions.handRepoCardsToDoop(c.id, conn.id, req.user!.id)
          if (!planned) await allowance.refundResidentTask(gate, req.user!.id)
          const cards = planned ? await actions.addRepoCards(c.id, input, req.user!.name, req.user!.id) : []
          return { cards: cards.map((card) => card.id), handedOver }
        }
        /* no Doop Agent plan, but an agent of their own over MCP (Claude Code,
           Codex…): the cards wait for it, the server reads the repo for it */
        if (gate.connected) {
          const cards = planned
            ? await actions.addRepoCards(c.id, { ...input, outside: true }, req.user!.name, req.user!.id)
            : []
          return { cards: cards.map((card) => card.id), outside: true }
        }
        return { limit: gate }
      })
      if (outcome.limit)
        return res.status(403).json({
          error: 'resident_limit',
          used: outcome.limit.used,
          limit: outcome.limit.limit,
          reason: 'repo-import',
        })
      res.json({
        cards: outcome.cards,
        rejected,
        runner: await importRunner(req.user!.id, !!outcome.outside),
        ...(outcome.handedOver ? { handedOver: outcome.handedOver } : {}),
      })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'import failed' })
    }
  })
}
