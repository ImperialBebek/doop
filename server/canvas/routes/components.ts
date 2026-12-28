import { createHash } from 'node:crypto'
import { COMPOSES_HEADER } from '../../../shared/frameCompose.ts'
import { maxFrameViewBytes } from '../../../shared/frameViews.ts'
import {
  componentDetail,
  ComponentError,
  findComponent,
  importableEntry,
  libraryEntry,
  LibraryPlanError,
  consumersAmong,
  libraryConsumers,
  LibraryPublisherError,
  libraryStatus,
  mayPublishFrom,
  publishToLibrary,
  unpublishFromLibrary,
  waitingLibraryUpdates,
} from '../components/componentActions.ts'
import {
  isLibrary,
  libraryBlock,
  librariesForCanvas,
  librariesOfWorkspace,
  snapshotAsDef,
  workspaceCanvases,
} from '../components/componentLibrary.ts'
import { z } from 'zod'
import { publishedCanvas } from './community.ts'
import { communityPicker } from '../components/communityComponents.ts'
import { previewDocument } from '../../render/componentPreview.ts'
import { componentThumbnail } from '../../render/componentThumbnails.ts'
import { codeSchema, propSchema } from '../../agents/componentTools.ts'
import { validated } from '../../http/validated.ts'
import { activeComponents, wireComponent, type ComponentDef } from '../../../shared/components.ts'
import type express from 'express'
import { frameMeta, htmlLoaded, loadedHtmlLength, residentDigest } from '../frames/frameHtml.ts'
import { store } from '../store.ts'
import { captureFeature } from '../../ops/featureEvents.ts'
import { canEditCanvas, canvasRole, canvasesAllowing, canvasesFor, canvasesHeld } from '../../workspaces/access.ts'
import { roleAllows } from '../../../shared/canvasRole.ts'
import * as workspaces from '../../workspaces/workspaces.ts'
import { transaction } from '../../db/writes/journal.ts'
import * as billing from '../../workspaces/billing.ts'
import { readableSources, runCanvasWrite, runPropertyWrite } from '../canvasWrites.ts'
import { updateLibraryConsumers } from '../components/libraryUpdates.ts'
import type { Canvas } from '../../../shared/types.ts'
import { userActor, requireCanvas, requireFrame } from '../../http/middleware/canvasAccess.ts'
import { placementsOf } from '../components/componentPlacements.ts'
import { usageByComponent } from '../components/componentUsage.ts'
import { loadOutlines } from '../frames/frameOutlines.ts'
import { holdForResponse, loadCanvas, loadCanvasContent } from '../../http/middleware/canvasLoading.ts'

/* Components. Reads are for anyone who can see the canvas; everything else edits it. */
function componentContext(req: express.Request, canvas: Canvas) {
  return { canvas, actor: userActor(req) }
}

/* The REST bodies, typed like the MCP tools' input (the same zod pieces), so a
   malformed field is a 400 and never reaches the engine; `head` is a library
   pull's alone and is not accepted here. */
/* `converted` stays, always empty, for an editor loaded before replace_matching went: it reads it
   after every create and would report a made component as a failure. Remove it in a later release. */
const componentCreateSchema = z.object({
  name: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  props: z.array(propSchema).optional(),
  code: codeSchema.optional(),
  frameId: z.string().optional(),
  element: z.string().optional(),
  autoProps: z.boolean().optional(),
  html: z.string().optional(),
  css: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
})
const libraryPublishSchema = z.object({
  components: z.array(z.string().max(200)).max(500).optional(),
})
const componentPatchSchema = z.object({
  name: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  props: z.array(propSchema).optional(),
  code: codeSchema.nullable().optional(),
  html: z.string().optional(),
  css: z.string().optional(),
  find: z.string().optional(),
  replace: z.string().optional(),
  expectedRev: z.number().optional(),
})

const isDefinition = (value: unknown): value is ComponentDef =>
  typeof value === 'object' && value !== null && 'template' in value && 'history' in value

/** A component route's answer as a browser gets it: the definition it hands back, itself or
 *  as `component`, without its earlier revisions (the revisions route lists those). */
function withoutRevisions(result: unknown): unknown {
  if (isDefinition(result)) return wireComponent(result)
  if (typeof result !== 'object' || result === null || !('component' in result)) return result
  return isDefinition(result.component) ? { ...result, component: wireComponent(result.component) } : result
}

/** One component call as one unit: a refusal answered by `componentRefusal` (a 400, a 402, a
 *  403) leaves nothing of the call behind. `run` may await (a write through the canvas write
 *  entry, server/canvas/canvasWrites.ts). The handler awaits that promise, and
 *  anything but a refusal rejects to the error handlers. A synchronous `run` is answered here and
 *  then, and anything but a refusal is thrown, as it always was. */
function componentRoute(res: express.Response, run: () => Promise<unknown>): Promise<void>
function componentRoute(res: express.Response, run: () => unknown): void
function componentRoute(res: express.Response, run: () => unknown): Promise<void> | void {
  const refused = (error: unknown) => {
    if (!componentRefusal(res, error)) throw error
  }
  try {
    const done = transaction(run)
    if (!(done instanceof Promise)) {
      res.json(withoutRevisions(done))
      return
    }
    return done.then((value) => void res.json(withoutRevisions(value)), refused)
  } catch (error) {
    refused(error)
  }
}

/** A component call's refusal as its answer; false when the error is not one. */
function componentRefusal(res: express.Response, error: unknown): boolean {
  /* the 402 every client turns into the upgrade prompt: for the workspace
     that needs a plan, or for making one when the canvas is personal */
  if (error instanceof LibraryPlanError) {
    res.status(402).json({
      error: error.workspaceId ? 'workspace_plan_required' : 'library_needs_workspace',
      ...(error.workspaceId ? { workspaceId: error.workspaceId } : {}),
      message: error.message,
    })
    return true
  }
  if (error instanceof LibraryPublisherError) {
    res.status(403).json({ error: error.message, code: 'library_publish_restricted' })
    return true
  }
  if (error instanceof ComponentError) {
    res.status(400).json({ error: error.message })
    return true
  }
  return false
}

export function mountComponentRoutes(app: express.Express): void {
  app.get('/api/canvases/:id/components', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    /* each one's earlier revisions are listed with it */
    await store.loadRevisions(canvas.id)
    await loadOutlines(canvas.id)
    const placements = placementsOf(canvas)
    /* the components in use; the soft-deleted ride along in the canvas itself (canvas.components) */
    res.json(activeComponents(canvas.components).map((def) => componentDetail(canvas, def, placements)))
  })

  /* what this canvas can take components from: its workspace's published libraries
     first (`library`, read from their snapshots), then every other canvas this
     person can read, newest edit first, as a linked copy. A canvas with no
     components is listed too (the panel shows it greyed), so the list reads like
     Home. Importing takes edit, and this walks every canvas the person can read,
     so a viewer gets no such scan */
  app.get('/api/canvases/:id/component-libraries', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const shared = librariesForCanvas(canvas)
    const published = shared.map((library) => ({
      id: library.canvasId,
      name: library.name,
      library: true,
      components: library.components.map((entry) => ({ ...libraryEntry(entry), instances: 0 })),
    }))
    // The Components tab shows publications. Only the import picker needs
    // to walk every other canvas this person can open.
    if (req.query.published === '1') return res.json(published)
    const sharedIds = new Set(shared.map((library) => library.canvasId))
    const others = (await canvasesFor(req.user!.id))
      .filter((meta) => meta.id !== canvas.id && !sharedIds.has(meta.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    /* every one of them is listed with its components; one that cannot be read just now says so */
    const unavailable = await store.loadOthers(
      others.map((meta) => meta.id),
      { tolerant: true },
    )
    res.json([
      ...published,
      ...others.flatMap((meta) => {
        const other = store.canvasIfLoaded(meta.id)
        if (!other) return []
        return [
          {
            id: other.id,
            name: other.name,
            updatedAt: meta.updatedAt,
            ...(meta.previewFrameId ? { previewFrameId: meta.previewFrameId } : {}),
            ...(meta.shared ? { shared: true } : {}),
            ...(unavailable.has(other.id) ? { unavailable: true } : {}),
            components: activeComponents(store.componentsIfLoaded(other.id) ?? []).map((def) => ({
              ...importableEntry(def),
              instances: 0,
            })),
          },
        ]
      }),
    ])
  })

  /* this canvas and the workspace library: whether it may have one (and what is
     in the way), what it has published, and which of its linked components have
     a newer published state waiting to be pulled */
  app.get('/api/canvases/:id/library', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    const summary = req.query.summary === '1'
    const block = libraryBlock(canvas)
    /* as a library: the canvases still on an older publication, among those this person can
       open. A canvas that has published nothing has none behind it, and is not asked */
    const behind = (!summary && isLibrary(canvas.id) ? await libraryConsumers(canvas) : []).filter(
      (consumer) => consumer.update_waiting,
    )
    const visible = behind.length
      ? await canvasesAllowing(
          req.user!.id,
          behind.map((consumer) => consumer.canvas_id),
        )
      : new Set<string>()
    // Layers needs only the notification dot. A detailed status needs
    // frame HTML only when a published update has an instance count.
    let updates = waitingLibraryUpdates(canvas)
    if (!summary && updates.length) {
      if (!(await store.load(canvas.id))) return res.status(404).json({ error: 'not found' })
      holdForResponse(res, canvas.id, 'all')
      updates = waitingLibraryUpdates(canvas)
    }
    const usage = !summary && updates.length ? usageByComponent(canvas) : undefined
    res.json({
      billing: billing.billingEnabled(),
      entitled: !block,
      ...(block ? { blocked: block.reason } : {}),
      ...(canvas.workspaceId ? { workspaceId: canvas.workspaceId } : {}),
      /* the workspace's publish setting, for this viewer; editing the canvas is a separate question */
      canPublish: mayPublishFrom(canvas, req.user?.id),
      ...libraryStatus(canvas),
      updates: updates.map(({ id, name }) => ({
        id,
        name,
        ...(usage ? { instances: usage.get(id)?.instances ?? 0 } : {}),
      })),
      behind: behind.flatMap((consumer) =>
        consumer.update_waiting && visible.has(consumer.canvas_id)
          ? [{ id: consumer.canvas_id, name: consumer.canvas_name, components: consumer.update_waiting }]
          : [],
      ),
    })
  })

  app.post('/api/canvases/:id/library/publish', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const body = validated(res, libraryPublishSchema, req.body ?? {})
    if (!body) return
    componentRoute(res, () => {
      const result = publishToLibrary(canvas.id, body.components, userActor(req), req.user!.id)
      captureFeature(req.user!.id, 'library_published', 'ui', {
        canvas_id: canvas.id,
        published: result.published.length,
        removed: result.removed.length,
      })
      return result
    })
  })

  /* update everywhere: pull this library's latest publication into every canvas of
     the workspace using it. Its own request, never part of a publish; it changes only
     canvases this person may edit and answers with what it did, canvas by canvas */
  app.post('/api/canvases/:id/library/update-consumers', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const userId = req.user!.id
    const canRead = async (id: string) => roleAllows(await canvasRole(userId, { id }), 'view')
    /* each canvas's edit right is read as the walk reaches it: access lost meanwhile counts */
    const canEdit = async (id: string) => {
      const other = store.canvasIfLoaded(id) ?? (await store.open(id))
      return !!other && (await canEditCanvas(userId, other))
    }
    try {
      const report = await updateLibraryConsumers(canvas.id, userActor(req), {
        canEdit,
        canRead,
        publisherId: userId,
      })
      captureFeature(userId, 'library_updated_everywhere', 'ui', {
        canvas_id: canvas.id,
        canvases: report.canvases.length,
        skipped: report.skipped.length,
      })
      res.json(report)
    } catch (error) {
      /* the same answers as its neighbours: 402 for the plan, 400 for a refusal. Anything
         else goes on to `undoRequest`, which undoes what the request changed before the
         error handlers answer it (it failed before any canvas was updated) */
      if (!componentRefusal(res, error)) {
        console.error(`[library] could not update the canvases using ${canvas.id}:`, error)
        throw error
      }
    }
  })

  /* stop sharing: the named components, or the whole library */
  app.delete('/api/canvases/:id/library', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const body = validated(res, libraryPublishSchema, req.body ?? {})
    if (!body) return
    componentRoute(res, () => unpublishFromLibrary(canvas.id, body.components, userActor(req), req.user!.id))
  })

  /* a workspace's libraries, for its own page: members only, like its fonts */
  app.get('/api/workspaces/:id/libraries', async (req, res) => {
    if (!workspaces.isWorkspaceMember(req.params.id, req.user!.id))
      return res.status(404).json({ error: 'workspace not found' })
    /* a library serves the canvases of its workspace: those are the ones asked what they use.
       One that cannot be read just now is not counted */
    const inWorkspace = await workspaceCanvases(req.params.id)
    /* the ones this person can open: a library in a private folder is listed to the people inside */
    const libraries = librariesOfWorkspace(req.params.id)
    const held = await canvasesHeld(
      req.user!.id,
      libraries.map((library) => library.canvasId),
      'view',
    )
    res.json(
      libraries.flatMap((library) => {
        const source = store.getCanvas(library.canvasId)
        if (!source || !held.has(library.canvasId)) return []
        return [
          {
            id: library.canvasId,
            name: library.name,
            components: library.components.length,
            publishedAt: Math.max(...library.components.map((entry) => entry.publishedAt)),
            usedBy: inWorkspace.filter((other) =>
              (store.componentsIfLoaded(other.id) ?? []).some(
                (def) => def.source?.library && def.source.canvasId === library.canvasId,
              ),
            ).length,
            /* how many of them are on an older publication: what "Update everywhere" would reach */
            behind: consumersAmong(source, inWorkspace).filter((consumer) => consumer.update_waiting).length,
          },
        ]
      }),
    )
  })

  app.post('/api/canvases/:id/components', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const { actor } = componentContext(req, canvas)
    const body = validated(res, componentCreateSchema, req.body)
    if (!body) return
    await componentRoute(res, async () => {
      if (typeof body.html === 'string') {
        const created = await runCanvasWrite(canvas.id, {
          type: 'create-component',
          from: { kind: 'html', ...body, html: body.html, props: body.props as never, name: String(body.name ?? '') },
          actor,
        })
        return { component: created.component, converted: [] }
      }
      const { changed, component } = await runCanvasWrite(canvas.id, {
        type: 'create-component',
        from: {
          kind: 'element',
          name: String(body.name ?? ''),
          description: body.description,
          props: body.props as never,
          code: body.code,
          frameId: String(body.frameId ?? ''),
          element: String(body.element ?? ''),
          autoProps: body.autoProps,
        },
        actor,
      })
      /* what the editor needs to undo this as one step, as the write left it */
      return { component, frames: changed, converted: [] }
    })
  })

  const communityPath = '/api/canvases/:id/community-components/:listing'
  const selection = z.object({ selected: z.array(z.string().max(200)).min(1).max(500), version: z.string().length(64) })
  app.route(communityPath).get(loadCanvasContent, communitySelection).post(loadCanvas, communitySelection)
  async function communitySelection(req: express.Request<{ id: string; listing: string }>, res: express.Response) {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const source = await publishedCanvas(req.params.listing)
    if (!source || canvas.id === source.id) return res.status(404).json({ error: 'not in the gallery' })
    const picker = communityPicker(source, canvas)
    if (req.method !== 'POST')
      return res
        .set('Cache-Control', 'private, no-store')
        .json({ components: picker.components, version: picker.version })
    const body = validated(res, selection, req.body)
    if (!body) return
    await componentRoute(res, async () => {
      const command = picker.copy(body.selected, body.version)
      const created = await runCanvasWrite(canvas.id, { ...command, actor: userActor(req) })
      return { count: created.length }
    })
  }

  app.post('/api/canvases/:id/components/import', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const source = String(req.body?.sourceCanvasId ?? '')
    /* the import reads the other canvas's components and tokens: nothing to import without them */
    try {
      await store.loadOthers([source], { tolerant: false })
    } catch (error) {
      console.error('[store] could not read the canvas to import from', source, error)
      res.set('Retry-After', '5')
      return res.status(503).json({ error: 'that canvas could not be read just now; try again' })
    }
    const origin = store.getCanvas(source)
    /* a workspace library goes by the canvas, like its fonts: whoever may edit here may use it */
    const shared = librariesForCanvas(canvas).some((library) => library.canvasId === source)
    if (!shared && (!origin || !roleAllows(await canvasRole(req.user!.id, origin), 'view')))
      return res.status(403).json({ error: 'this account cannot read that canvas' })
    await componentRoute(res, async () => {
      const { component: def } = await runCanvasWrite(canvas.id, {
        type: 'import-component',
        from: source,
        component: String(req.body?.component ?? ''),
        actor: userActor(req),
      })
      if (def.source?.library) captureFeature(req.user!.id, 'library_component_used', 'ui', { canvas_id: canvas.id })
      return def
    })
  })

  app.patch('/api/canvases/:id/components/:componentId', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const body = validated(res, componentPatchSchema, req.body)
    if (!body) return
    await componentRoute(res, () =>
      runCanvasWrite(canvas.id, {
        type: 'update-component',
        component: req.params.componentId,
        input: { ...body, props: body.props as never },
        actor: userActor(req),
      }),
    )
  })

  app.delete('/api/canvases/:id/components/:componentId', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    await componentRoute(res, () =>
      runCanvasWrite(canvas.id, {
        type: 'delete-component',
        component: req.params.componentId,
        actor: userActor(req),
      }),
    )
  })

  /* a deleted component back in use (the `/restore` beside it puts a component back to an earlier revision) */
  app.post('/api/canvases/:id/components/:componentId/undelete', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    await componentRoute(res, () =>
      runCanvasWrite(canvas.id, {
        type: 'restore-component',
        component: req.params.componentId,
        actor: userActor(req),
      }),
    )
  })

  /* every instance of a component turned into plain markup, in the background queue */
  app.post('/api/canvases/:id/components/:componentId/detach-instances', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    await componentRoute(res, async () => {
      const { queued, instances, frames } = await runCanvasWrite(canvas.id, {
        type: 'detach-instances',
        component: req.params.componentId,
        actor: userActor(req),
      })
      return { queued, instances, frames }
    })
  })

  app.post('/api/canvases/:id/components/:componentId/restore', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    await componentRoute(res, () =>
      runCanvasWrite(canvas.id, {
        type: 'restore-component-version',
        component: req.params.componentId,
        rev: Number(req.body?.rev),
        actor: userActor(req),
      }),
    )
  })

  /* the revisions a component can be put back to, oldest first: what `init` and the
     `component` messages leave out, read when something shows them */
  app.get('/api/canvases/:id/components/:componentId/revisions', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    await store.loadRevisions(canvas.id)
    const def = canvas.components?.find((candidate) => candidate.id === req.params.componentId)
    if (!def) return res.status(404).json({ error: 'component not found' })
    res.json({ rev: def.rev, revisions: def.history })
  })

  app.post('/api/canvases/:id/components/:componentId/sync', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    /* the canvases its components came from that this person may read */
    const userId = req.user!.id
    const readable = await readableSources(canvas.id, async (id) =>
      roleAllows(await canvasRole(userId, { id }), 'view'),
    )
    await componentRoute(res, async () => {
      const result = await runCanvasWrite(canvas.id, {
        type: 'sync-component',
        component: req.params.componentId,
        readable,
        actor: userActor(req),
      })
      if (result.updated && result.component.source?.library)
        captureFeature(req.user!.id, 'library_update_pulled', 'ui', { canvas_id: canvas.id })
      return result
    })
  })

  app.get('/api/canvases/:id/components/:componentId/preview', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    // Only the cards request images. Older readers still get a live HTML sheet.
    const preview = async (id: string, def: ComponentDef) => {
      if (req.query.thumbnail !== '1') return res.json(previewDocument(id, def))
      res.set('Cache-Control', 'private, no-store')
      return res.json(await componentThumbnail(id, def, req.user?.id))
    }
    /* ?library=<canvas>: a component the workspace library publishes, as published,
       for a canvas that does not use it yet */
    const libraryId = typeof req.query.library === 'string' ? req.query.library : ''
    if (libraryId) {
      const snapshot = librariesForCanvas(canvas)
        .find((library) => library.canvasId === libraryId)
        ?.components.find((entry) => entry.id === req.params.componentId)
      if (!snapshot) return res.status(404).json({ error: 'component not found' })
      return preview(libraryId, snapshotAsDef(snapshot))
    }
    const def = findComponent(canvas.id, req.params.componentId)
    if (!def) return res.status(404).json({ error: 'component not found' })
    return preview(canvas.id, def)
  })

  app.post('/api/frames/:id/instances', async (req, res) => {
    const current = await requireFrame(req, res, req.params.id, 'edit')
    if (!current) return
    const body = req.body ?? {}
    await componentRoute(res, () =>
      runCanvasWrite(current.canvasId, {
        type: 'insert-instance',
        input: {
          frameId: current.id,
          component: String(body.component ?? ''),
          props: body.props,
          target: body.target,
          position: body.position,
        },
        actor: userActor(req),
      }),
    )
  })

  app.patch('/api/frames/:id/component-property', async (req, res) => {
    const frame = await requireFrame(req, res, req.params.id, 'edit')
    if (!frame) return
    const result = await runPropertyWrite(frame, req.body?.command, userActor(req), req.user!.id)
    const status =
      result.kind === 'invalid'
        ? 400
        : result.kind === 'unsupported'
          ? 422
          : result.kind === 'pending' || result.kind === 'conflict'
            ? 409
            : 200
    // The room can arrive first or be disconnected. A retry may be older
    // than the current frame, so only attach a matching acknowledgement.
    if (result.kind === 'committed' || result.kind === 'repeated') {
      const { kind, version, changed } = result
      const receipt = { kind, version, changed }
      if (
        req.body?.includeFrame !== true ||
        store.getFrame(frame.id) !== frame ||
        frame.updatedAt !== version ||
        !htmlLoaded(frame)
      ) {
        res.json(receipt)
        return
      }
      const reference = 'reference' in result && result.reference
      if (reference && req.body.framePatch === 1 && req.get(COMPOSES_HEADER)) {
        const length = loadedHtmlLength(frame)
        if (length > 8192 && length <= maxFrameViewBytes) {
          const digest = residentDigest(frame) ?? createHash('sha256').update(frame.html, 'utf16le').digest('hex')
          const reply = { ...receipt, patch: { frame: frameMeta(frame), reference, digest } }
          if (Buffer.byteLength(JSON.stringify(reply)) <= 8192) {
            res.json(reply)
            return
          }
        }
      }
      res.json({ ...receipt, frame })
      return
    }
    res.status(status).json(result)
  })

  app.patch('/api/frames/:id/instances', async (req, res) => {
    const current = await requireFrame(req, res, req.params.id, 'edit')
    if (!current) return
    const changes = Array.isArray(req.body?.changes) ? req.body.changes : []
    await componentRoute(res, () =>
      runCanvasWrite(current.canvasId, {
        type: 'change-instances',
        frameId: current.id,
        changes,
        actor: userActor(req),
      }),
    )
  })
}
