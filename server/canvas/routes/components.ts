import { createHash } from 'node:crypto'
import type express from 'express'
import { roleAllows } from '../../../shared/canvasRole.ts'
import { activeComponents, wireComponent, type ComponentDef } from '../../../shared/components.ts'
import { COMPOSES_HEADER } from '../../../shared/frameCompose.ts'
import { maxFrameViewBytes } from '../../../shared/frameViews.ts'
import type { Canvas } from '../../../shared/types.ts'
import { canEditCanvas, canvasRole, canvasesAllowing, canvasesFor, canvasesHeld } from '../../workspaces/access.ts'
import { Refusal, refuse, routesOn, type Gate } from '../../http/apiRoute.ts'
import * as billing from '../../workspaces/billing.ts'
import { readableSources, runCanvasWrite, runPropertyWrite } from '../canvasWrites.ts'
import { publishedCanvas } from './community.ts'
import { communityPicker } from '../components/communityComponents.ts'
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
import { placementsOf } from '../components/componentPlacements.ts'
import { previewDocument } from '../../render/componentPreview.ts'
import { componentThumbnail } from '../../render/componentThumbnails.ts'
import { usageByComponent } from '../components/componentUsage.ts'
import { captureFeature } from '../../ops/featureEvents.ts'
import { frameMeta, htmlLoaded, loadedHtmlLength, residentDigest } from '../frames/frameHtml.ts'
import { loadOutlines } from '../frames/frameOutlines.ts'
import { transaction } from '../../db/writes/journal.ts'
import { updateLibraryConsumers } from '../components/libraryUpdates.ts'
import { holdForResponse, loadCanvas, loadCanvasContent } from '../../http/middleware/canvasLoading.ts'
import { canvas, frame } from '../../http/middleware/gates.ts'
import { workspace } from '../../workspaces/workspaces.ts'
import { store } from '../store.ts'

const viewer = canvas('view', loadCanvasContent)
const editor = canvas('edit', loadCanvas)

/** Someone who edits the canvas, and the listed community canvas they pick components from. */
const picking = (load: typeof loadCanvas) => {
  const target = canvas('edit', load)
  return {
    ...target,
    admit: async (req, res) => {
      const found = await target.admit(req, res)
      if (!found) return found
      const source = await publishedCanvas(req.params.listing)
      if (!source || source.id === found.canvas.id) return refuse(404, 'not in the gallery')
      return { ...found, picker: communityPicker(source, found.canvas) }
    },
  } satisfies Gate<{ id: string; listing: string }, object>
}

/** One component call as one unit: a refusal (a 400, a 402, a 403) leaves nothing of it behind. */
async function asUnit<Result>(run: () => Result | Promise<Result>): Promise<Result | Refusal> {
  try {
    return await transaction(run)
  } catch (error) {
    return refusalOf(error)
  }
}

/** A component call's refusal as its answer. Any other error is the request's failure. */
function refusalOf(error: unknown): Refusal {
  /* the 402 every client turns into the upgrade prompt: for the workspace
     that needs a plan, or for making one when the canvas is personal */
  if (error instanceof LibraryPlanError) {
    const { workspaceId, message } = error
    return workspaceId
      ? refuse(402, { error: 'workspace_plan_required', workspaceId, message })
      : refuse(402, { error: 'library_needs_workspace', message })
  }
  if (error instanceof LibraryPublisherError)
    return refuse(403, { error: error.message, code: 'library_publish_restricted' })
  if (error instanceof ComponentError) return refuse(400, error.message)
  throw error
}

/** A component as a library this canvas may use last published it. */
function publishedDef(canvas: Canvas, libraryId: string, componentId: string) {
  const library = librariesForCanvas(canvas).find((shared) => shared.canvasId === libraryId)
  const snapshot = library?.components.find((entry) => entry.id === componentId)
  return snapshot && snapshotAsDef(snapshot)
}

const wired = <Result extends { component: ComponentDef }>({ component, ...rest }: Result) => ({
  ...rest,
  component: wireComponent(component),
})

export function mountComponentRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('GET /api/canvases/:id/components', viewer, async ({ canvas }) => {
    /* each one's earlier revisions are listed with it */
    await store.revisions.load(canvas.id)
    await loadOutlines(canvas.id)
    const placements = placementsOf(canvas)
    return activeComponents(canvas.components).map((def) => componentDetail(canvas, def, placements))
  })

  /* the other canvases are listed newest edit first, one with no components too (the panel shows
     it greyed), so the list reads like Home. Importing takes edit, and this walks every canvas
     the person can read, so a viewer gets no such scan */
  on(
    'GET /api/canvases/:id/component-libraries',
    canvas('edit', loadCanvasContent),
    async ({ canvas, query, user }) => {
      const shared = librariesForCanvas(canvas)
      const published = shared.map((library) => ({
        id: library.canvasId,
        name: library.name,
        library: true,
        components: library.components.map((entry) => ({ ...libraryEntry(entry), instances: 0 })),
      }))
      if (query.published) return published
      const sharedIds = new Set(shared.map((library) => library.canvasId))
      const others = (await canvasesFor(user.id))
        .filter((meta) => meta.id !== canvas.id && !sharedIds.has(meta.id))
        .sort((a, b) => b.updatedAt - a.updatedAt)
      /* every one of them is listed with its components; one that cannot be read just now says so */
      const unavailable = await store.content.loadOthers(
        others.map((meta) => meta.id),
        { tolerant: true },
      )
      return [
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
      ]
    },
  )

  on('GET /api/canvases/:id/library', viewer, async ({ canvas, query: { summary }, user, res }) => {
    const block = libraryBlock(canvas)
    /* as a library: the canvases still on an older publication, among those this person can
       open. A canvas that has published nothing has none behind it, and is not asked */
    const behind = (!summary && isLibrary(canvas.id) ? await libraryConsumers(canvas) : []).filter(
      (consumer) => consumer.update_waiting,
    )
    const visible = behind.length
      ? await canvasesAllowing(
          user.id,
          behind.map((consumer) => consumer.canvas_id),
        )
      : new Set<string>()
    // Layers needs only the notification dot. A detailed status needs
    // frame HTML only when a published update has an instance count.
    let updates = waitingLibraryUpdates(canvas)
    if (!summary && updates.length) {
      if (!(await store.load(canvas.id))) return refuse(404, 'not found')
      holdForResponse(res, canvas.id, 'all')
      updates = waitingLibraryUpdates(canvas)
    }
    const usage = !summary && updates.length ? usageByComponent(canvas) : undefined
    return {
      billing: billing.billingEnabled(),
      entitled: !block,
      ...(block ? { blocked: block.reason } : {}),
      ...(canvas.workspaceId ? { workspaceId: canvas.workspaceId } : {}),
      /* the workspace's publish setting, for this viewer; editing the canvas is a separate question */
      canPublish: await mayPublishFrom(canvas, user.id),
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
    }
  })

  on('POST /api/canvases/:id/library/publish', editor, ({ canvas, body, actor, user }) =>
    asUnit(async () => {
      const result = await publishToLibrary(canvas.id, body.components, actor, user.id)
      captureFeature(user.id, 'library_published', 'ui', {
        canvas_id: canvas.id,
        published: result.published.length,
        removed: result.removed.length,
      })
      return result
    }),
  )

  /* its own request, never part of a publish; it changes only canvases this person may edit */
  on('POST /api/canvases/:id/library/update-consumers', editor, async ({ canvas, actor, user }) => {
    const canRead = async (id: string) => roleAllows(await canvasRole(user.id, { id }), 'view')
    /* each canvas's edit right is read as the walk reaches it: access lost meanwhile counts */
    const canEdit = async (id: string) => {
      const other = store.canvasIfLoaded(id) ?? (await store.open(id))
      return !!other && (await canEditCanvas(user.id, other))
    }
    try {
      const report = await updateLibraryConsumers(canvas.id, actor, { canEdit, canRead, publisherId: user.id })
      captureFeature(user.id, 'library_updated_everywhere', 'ui', {
        canvas_id: canvas.id,
        canvases: report.canvases.length,
        skipped: report.skipped.length,
      })
      return report
    } catch (error) {
      /* not a unit: a canvas that is done stays done. What is no refusal goes on to
         `undoRequest`, which undoes what the request changed before the error handlers answer
         it (it failed before any canvas was updated) */
      return refusalOf(error)
    }
  })

  on('DELETE /api/canvases/:id/library', editor, ({ canvas, body, actor, user }) =>
    asUnit(() => unpublishFromLibrary(canvas.id, body.components, actor, user.id)),
  )

  /* members only, like its fonts */
  on('GET /api/workspaces/:id/libraries', workspace(), async ({ workspace, user }) => {
    /* a library serves the canvases of its workspace: those are the ones asked what they use.
       One that cannot be read just now is not counted */
    const inWorkspace = await workspaceCanvases(workspace.id)
    /* the ones this person can open: a library in a private folder is listed to the people inside */
    const libraries = librariesOfWorkspace(workspace.id)
    const held = await canvasesHeld(
      user.id,
      libraries.map((library) => library.canvasId),
      'view',
    )
    return libraries.flatMap((library) => {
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
          behind: consumersAmong(source, inWorkspace).filter((consumer) => consumer.update_waiting).length,
        },
      ]
    })
  })

  on('POST /api/canvases/:id/components', editor, ({ canvas, body, actor }) =>
    asUnit(async () => {
      const name = body.name ?? ''
      const props = body.props as never
      if (body.html !== undefined) {
        const from = { ...body, kind: 'html', html: body.html, props, name } as const
        const created = await runCanvasWrite(canvas.id, { type: 'create-component', from, actor })
        return { component: wireComponent(created.component), converted: [] }
      }
      const { description, code, frameId = '', element = '', autoProps } = body
      const { changed, component } = await runCanvasWrite(canvas.id, {
        type: 'create-component',
        from: { kind: 'element', name, description, props, code, frameId, element, autoProps },
        actor,
      })
      return { component: wireComponent(component), frames: changed, converted: [] }
    }),
  )

  on('GET /api/canvases/:id/community-components/:listing', picking(loadCanvasContent), ({ picker, res }) => {
    res.set('Cache-Control', 'private, no-store')
    return { components: picker.components, version: picker.version }
  })

  on('POST /api/canvases/:id/community-components/:listing', picking(loadCanvas), ({ canvas, picker, body, actor }) =>
    asUnit(async () => {
      const command = picker.copy(body.selected, body.version)
      return { count: (await runCanvasWrite(canvas.id, { ...command, actor })).length }
    }),
  )

  on('POST /api/canvases/:id/components/import', editor, async ({ canvas, body, actor, user }) => {
    const { sourceCanvasId: source, component } = body
    /* the import reads the other canvas's components and tokens: nothing to import without them */
    try {
      await store.content.loadOthers([source], { tolerant: false })
    } catch (error) {
      console.error('[store] could not read the canvas to import from', source, error)
      return refuse(503, 'that canvas could not be read just now; try again', { 'Retry-After': '5' })
    }
    const origin = store.getCanvas(source)
    /* a workspace library goes by the canvas, like its fonts: whoever may edit here may use it */
    const shared = librariesForCanvas(canvas).some((library) => library.canvasId === source)
    if (!shared && (!origin || !roleAllows(await canvasRole(user.id, origin), 'view')))
      return refuse(403, 'this account cannot read that canvas')
    return asUnit(async () => {
      const command = { type: 'import-component', from: source, component, actor } as const
      const { component: def } = await runCanvasWrite(canvas.id, command)
      if (def.source?.library) captureFeature(user.id, 'library_component_used', 'ui', { canvas_id: canvas.id })
      return wireComponent(def)
    })
  })

  on('PATCH /api/canvases/:id/components/:componentId', editor, ({ canvas, params, body, actor }) =>
    asUnit(async () => {
      const input = { ...body, props: body.props as never }
      const command = { type: 'update-component', component: params.componentId, input, actor } as const
      return wired(await runCanvasWrite(canvas.id, command))
    }),
  )

  on('DELETE /api/canvases/:id/components/:componentId', editor, ({ canvas, params, actor }) =>
    asUnit(() => runCanvasWrite(canvas.id, { type: 'delete-component', component: params.componentId, actor })),
  )

  on('POST /api/canvases/:id/components/:componentId/undelete', editor, ({ canvas, params, actor }) =>
    asUnit(async () =>
      wired(await runCanvasWrite(canvas.id, { type: 'restore-component', component: params.componentId, actor })),
    ),
  )

  on('POST /api/canvases/:id/components/:componentId/detach-instances', editor, ({ canvas, params, actor }) =>
    asUnit(async () => {
      const command = { type: 'detach-instances', component: params.componentId, actor } as const
      const { queued, instances, frames } = await runCanvasWrite(canvas.id, command)
      return { queued, instances, frames }
    }),
  )

  on('POST /api/canvases/:id/components/:componentId/restore', editor, ({ canvas, params, body: { rev }, actor }) =>
    asUnit(async () => {
      const command = { type: 'restore-component-version', component: params.componentId, rev, actor } as const
      return wired(await runCanvasWrite(canvas.id, command))
    }),
  )

  on('GET /api/canvases/:id/components/:componentId/revisions', viewer, async ({ canvas, params }) => {
    await store.revisions.load(canvas.id)
    const def = canvas.components?.find((candidate) => candidate.id === params.componentId)
    return def ? { rev: def.rev, revisions: def.history } : refuse(404, 'component not found')
  })

  on('POST /api/canvases/:id/components/:componentId/sync', editor, async ({ canvas, params, actor, user }) => {
    /* the canvases its components came from that this person may read */
    const readable = await readableSources(canvas.id, async (id) =>
      roleAllows(await canvasRole(user.id, { id }), 'view'),
    )
    return asUnit(async () => {
      const command = { type: 'sync-component', component: params.componentId, readable, actor } as const
      const result = await runCanvasWrite(canvas.id, command)
      if (result.updated && result.component.source?.library)
        captureFeature(user.id, 'library_update_pulled', 'ui', { canvas_id: canvas.id })
      return wired(result)
    })
  })

  on('GET /api/canvases/:id/components/:componentId/preview', viewer, ({ canvas, params, query, user, res }) => {
    const { library } = query
    const def = library
      ? publishedDef(canvas, library, params.componentId)
      : findComponent(canvas.id, params.componentId)
    if (!def) return refuse(404, 'component not found')
    const from = library || canvas.id
    // Only the cards request images. Older readers still get a live HTML sheet.
    if (!query.thumbnail) return previewDocument(from, def)
    res.set('Cache-Control', 'private, no-store')
    return componentThumbnail(from, def, user.id)
  })

  on('POST /api/frames/:id/instances', frame('edit'), ({ frame, body, actor }) =>
    asUnit(() =>
      runCanvasWrite(frame.canvasId, { type: 'insert-instance', input: { ...body, frameId: frame.id }, actor }),
    ),
  )

  on('PATCH /api/frames/:id/component-property', frame('edit'), async ({ frame, body, actor, user, req }) => {
    const result = await runPropertyWrite(frame, body.command, actor, user.id)
    if (result.kind !== 'committed' && result.kind !== 'repeated')
      return refuse(result.kind === 'invalid' ? 400 : result.kind === 'unsupported' ? 422 : 409, result)
    const { kind, version, changed } = result
    const receipt = { kind, version, changed }
    // The room can arrive first or be disconnected. A retry may be older
    // than the current frame, so only attach a matching acknowledgement.
    if (!body.includeFrame || store.getFrame(frame.id) !== frame || frame.updatedAt !== version || !htmlLoaded(frame))
      return receipt
    const reference = 'reference' in result && result.reference
    if (reference && body.framePatch && req.get(COMPOSES_HEADER)) {
      const length = loadedHtmlLength(frame)
      if (length > 8192 && length <= maxFrameViewBytes) {
        const digest = residentDigest(frame) ?? createHash('sha256').update(frame.html, 'utf16le').digest('hex')
        const reply = { ...receipt, patch: { frame: frameMeta(frame), reference, digest } }
        if (Buffer.byteLength(JSON.stringify(reply)) <= 8192) return reply
      }
    }
    return { ...receipt, frame }
  })

  on('PATCH /api/frames/:id/instances', frame('edit'), ({ frame, body: { changes }, actor }) =>
    asUnit(() => runCanvasWrite(frame.canvasId, { type: 'change-instances', frameId: frame.id, changes, actor })),
  )
}
