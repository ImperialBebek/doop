import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RequestId } from '@modelcontextprotocol/sdk/types.js'
import type { McpCall, McpDiagnostics } from './mcp/diagnostics.ts'
import { hasGuardedEdit } from './agentPropertyEdits.ts'
import { isCompactCanvasView } from './canvasOverview.ts'
import type { PageScope } from '../canvas/canvasLifecycle.ts'
import { isActorCanvas } from '../canvas/actor/actorCanvasRegistry.ts'
import { findComponent } from '../../shared/components.ts'
import { loadComponentFrames, loadOutlines } from '../canvas/frames/frameOutlines.ts'
import { settleForRead } from '../canvas/frames/propagation.ts'
import { sectionToolShapes } from './sectionToolShapes.ts'
import { store } from '../canvas/store.ts'
import { detached, restOn } from '../db/writes/journal.ts'
import { runOperation } from '../canvas/workBudget.ts'
import { WriteRefusedError } from '../lib/writeRefusal.ts'
import { NotSaved } from '../db/writes/notSaved.ts'
import { RetryLaterError } from '../lib/retryLater.ts'

/** The canvases a tool call names: `canvas_id`, and the canvases of
 *  `frame_id` / `frame_ids`, found in memory. The frames whose canvas is not
 *  in memory are listed apart, for `withArgsCanvases` to find by their rows. */
function argsCanvases(args: unknown): { canvasIds: Set<string>; unplaced: string[] } {
  const canvasIds = new Set<string>()
  const unplaced: string[] = []
  if (!args || typeof args !== 'object') return { canvasIds, unplaced }
  const { canvas_id, frame_id, frame_ids } = args as Record<string, unknown>
  if (typeof canvas_id === 'string') canvasIds.add(canvas_id)
  const ids: unknown[] = Array.isArray(frame_ids) ? frame_ids : []
  for (const id of [frame_id, ...ids]) {
    if (typeof id !== 'string') continue
    const canvasId = store.getFrame(id)?.canvasId
    if (canvasId) canvasIds.add(canvasId)
    else unplaced.push(id)
  }
  return { canvasIds, unplaced }
}

/** Tools that read the frame they name and no other. */
const READS_ONE_FRAME = new Set([
  'api frame.read',
  'get_frame',
  'get_frame_screenshot',
  'inspect_frame',
  'list_frame_versions',
])

/** Tools that write the frame they name and no other: they read it and the component mains
 *  (`store.frameScope`). Deleting a frame looks through all of them for another copy of a main,
 *  so it is not one of these. */
const WRITES_ONE_FRAME = new Set([
  'api frame.write',
  'append_frame_html',
  'edit_frame_html',
  'restore_frame_version',
  'set_frame_approval',
  'set_frame_html',
  'update_frame',
])

/** Tools that list the canvas's frames or components: what they say of a frame is on its row
 *  (server/canvas/frames/frameOutlines.ts). */
const LISTS = new Set(['get_canvas', 'get_component', 'list_components'])
const COMPONENT_WRITES = new Set([
  'create_component',
  'create_components',
  'update_component',
  'restore_component_version',
  'delete_component',
])

/** Load the canvases a tool call names and hold them while `run` works, so
 *  tools keep reading the store synchronously and a slow one (an import
 *  waiting on another service) keeps its canvas (store.load, store.hold).
 *  One that only `reads` them answers without waiting for what is on its way
 *  to Postgres. */
export async function withArgsCanvases<T>(
  args: unknown,
  run: () => T | Promise<T>,
  tool = '',
  reads = false,
  call?: McpCall,
): Promise<T> {
  const input = args as Record<string, unknown> | undefined
  const sectionTool = Object.hasOwn(sectionToolShapes, tool)
  const named = argsCanvases(sectionTool ? { canvas_id: input?.canvas_id } : args)
  if (call) call.canvasId = named.canvasIds.values().next().value
  /* a frame whose canvas left memory (or no such frame): found by its row, which opens its canvas */
  for (const frameId of named.unplaced) {
    const canvasId = (await store.openFrame(frameId))?.canvasId
    if (call) call.canvasId ??= canvasId
    if (canvasId) named.canvasIds.add(canvasId)
  }
  const canvasIds = [...named.canvasIds]
  // A preview chooses one bounded slice after access has been checked.
  const preview = tool === 'get_tokens' && !!args && typeof args === 'object' && 'impact_of' in args
  const indexOnly =
    sectionTool || tool === 'duplicate_canvas' || (tool === 'get_canvas' && isCompactCanvasView(input?.view))
  const lists = LISTS.has(tool) && !indexOnly
  const target = typeof input?.frame_id === 'string' ? input.frame_id : undefined
  const targeted = READS_ONE_FRAME.has(tool) || (tool === 'update_instances' && hasGuardedEdit(input?.instances))
  const selected = new Map<string, PageScope>()
  const scopeOn = (canvasId: string): PageScope | undefined => {
    if (selected.has(canvasId)) return selected.get(canvasId)
    if (indexOnly) return { pages: [], frames: [] }
    if (target === undefined) return undefined
    // The actor already owns all mains and validates them when applying the edit.
    if (targeted || (tool === 'edit_frame_html' && isActorCanvas(canvasId))) return { pages: [], frames: [target] }
    return WRITES_ONE_FRAME.has(tool) ? store.frameScope(canvasId, target) : undefined
  }
  await Promise.all(
    canvasIds.map(async (id) => {
      /* opened first: its components say which frames hold a main */
      if (preview) return
      const canvas = await store.open(id)
      if (!canvas) return
      if (COMPONENT_WRITES.has(tool)) {
        const defs = canvas.components ?? []
        const wanted = typeof input?.component === 'string' ? findComponent(defs, input.component) : undefined
        const scope = await loadComponentFrames(canvas, wanted ? [wanted.id] : [], 'write', target)
        selected.set(id, scope)
        return
      }
      if (lists) return loadOutlines(id)
      const scope = scopeOn(id)
      await (scope ? store.loadPages(id, scope.pages, scope.frames) : store.load(id))
    }),
  )
  const releases = canvasIds.map((id) => store.hold(id, scopeOn(id)))
  const work = () => {
    if (!reads) for (const id of canvasIds) restOn(id)
    return run()
  }
  try {
    /* a check right after a component change sees it, not the frame as it was queued */
    await settleForRead(tool, canvasIds)
    /* one tool call is one operation: a work budget of its own (server/canvas/workBudget.ts) and a
       write boundary of its own (server/db/writes/journal.ts), committed when the tool returns.
       Detached from the HTTP request that carries it, so the calls of one batch never
       share a boundary and none waits on the response to be sent */
    return await detached(() => runOperation(`mcp ${tool || 'tool'}`, canvasIds[0], work))
  } finally {
    for (const release of releases) release()
  }
}

/** Every tool registered on `server` from here on loads and holds its
 *  canvases. A tool with an input schema is called with (args, extra), one
 *  without with (extra) alone. */
export function loadToolTargets(server: McpServer, diagnostics?: McpDiagnostics): void {
  type Register = typeof server.registerTool
  type Callback = Parameters<Register>[2]
  const register: Register = server.registerTool.bind(server)
  server.registerTool = ((name: string, config: Parameters<Register>[1], callback: Callback) => {
    diagnostics?.registered.add(name)
    return register(name, config, (async (...params: unknown[]) => {
      const call = diagnostics?.begin((params.at(-1) as { requestId: RequestId }).requestId, name)
      let executing = false
      const invoke = () => (callback as (...forwarded: unknown[]) => unknown)(...params)
      const forward = () => {
        executing = true
        return call && diagnostics ? diagnostics.run(call, invoke) : invoke()
      }
      const reads = (config as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint
      try {
        return await (params.length > 1 ? withArgsCanvases(params[0], forward, name, reads, call) : forward())
      } catch (error) {
        if (call) diagnostics?.exception(call, error, executing)
        /* what was not saved says so in the words a person gets */
        if (error instanceof NotSaved) throw error
        /* A load or a save could not catch up, or the operation undid a refused write. Tell the agent why. */
        if (error instanceof WriteRefusedError || error instanceof RetryLaterError)
          return { content: [{ type: 'text' as const, text: `Error: ${error.message}` }], isError: true }
        throw error
      }
    }) as unknown as Callback)
  }) as Register
}
