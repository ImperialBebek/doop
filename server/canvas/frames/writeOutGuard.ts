import { isMainThread } from 'node:worker_threads'
import { env } from '../../env.ts'

/* One turn may write out about what one answer carries (`viewPage` in server/canvas/frames/frameViews.ts stops at
   2 MB, one frame over at most). A pass over a page or a canvas goes far past it. */
const MAX_CHARS_A_TURN = 4_000_000

/* What one frame may take of this thread: about 10 ms of parsing, as MAX_PARSE_HERE in server/canvas/frames/frameMaps.ts. */
const MAX_FRAME_CHARS = 128 * 1024

/** The operations that leave a large frame to a worker, by name (server/canvas/workBudget.ts). Writing one out or parsing
 *  one here again is a step back. The others join as they are moved. */
const ON_WORKERS: readonly RegExp[] = [
  /^mcp (?:api frame\.(?:read|write|create)|get_frame|set_frame_html|create_frame|append_frame_html)$/,
  /^resident (?:get_frame_html|set_frame_html|create_frame|commit_frame_rewrite)$/,
  /^(?:design sync|website import|Meta pull|POST \/ingest\/[^/]+)$/,
  /^(?:POST \/api\/canvases\/[^/]+\/frames|PATCH \/api\/frames\/[^/]+)$/,
  /^PATCH \/api\/frames\/[^/]+\/elements\/[^/]+$/,
  /^(?:POST \/api\/frames\/[^/]+\/append|settle stream of frame .*)$/,
  /^(?:(?:mcp|resident) restore_frame_version|(?:GET|POST) \/api\/frames\/[^/]+\/versions\/.*)$/,
  /^(?:POST \/api\/frames\/[^/]+\/(?:comments|element-id)|PATCH \/api\/comments\/[^/]+\/anchor|element id backfill)$/,
  /^(?:mcp|resident) (?:get|set)_section_handoff$/,
  /^PUT \/api\/canvases\/[^/]+\/pages\/[^/]+\/sections\/[^/]+\/handoff$/,
  /^(?:mcp|resident) export_layer$/,
  /^(?:(?:mcp|resident) (?:insert_instance|update_instances)|(?:POST|PATCH) \/api\/frames\/[^/]+\/instances)$/,
  /^PATCH \/api\/frames\/[^/]+\/component-property$/,
  /^(?:mcp|resident) (?:create_component|update_component|restore_component|restore_component_version)$/,
  /^(?:POST \/api\/canvases\/[^/]+\/components|PATCH \/api\/canvases\/[^/]+\/components\/[^/]+)$/,
  /^POST \/api\/canvases\/[^/]+\/components\/[^/]+\/(?:undelete|restore)$/,
  /^queue (?:detach|propagate) frame .*$/,
  /^GET \/api\/canvases\/[^/]+\/frame-views$/,
  /^(?:mcp duplicate_canvas|POST \/api\/(?:canvases\/[^/]+(?:\/pages\/[^/]+)?\/duplicate|community\/[^/]+\/copy))$/,
  /^(?:mcp|resident) (?:create_tokens|set_tokens|set_token_themes)$/,
  /^(?:POST|PUT|DELETE) \/api\/canvases\/[^/]+\/(?:tokens|token-themes)(?:\/[^/]+)?$/,
]

let turn: { frames: number; chars: number } | undefined
const reported = new Set<string>()

/** Called with the HTML of every frame written out on this thread because something read it
 *  (server/canvas/frames/frameHtml.ts). Many in one turn of the event loop is a pass that should have had them
 *  written out ahead (server/canvas/frames/writeOut.ts): nobody else is served until it is through. It is logged
 *  once per place that does it, or with DOOP_WRITE_OUT_GUARD=throw (the test harness) refused. */
export function noteWriteOut(html: string, operation: string | undefined): string {
  noteFrameWork('written out', html.length, operation)
  if (!turn) {
    turn = { frames: 0, chars: 0 }
    setImmediate(() => (turn = undefined))
  }
  turn.frames++
  turn.chars += html.length
  if (turn.frames < 2 || turn.chars <= MAX_CHARS_A_TURN) return html
  const error = new Error(
    `${turn.frames} frames (${turn.chars} characters) were written out in one turn of the event loop: have them written out ahead with writtenFrames (server/canvas/frames/writeOut.ts)`,
  )
  report(error)
  return html
}

/** Called with the length of every document parsed, and of every frame written out. */
export function noteFrameWork(done: 'parsed' | 'written out', chars: number, operation: string | undefined) {
  if (chars <= MAX_FRAME_CHARS || !isMainThread || operation === undefined) return
  if (!ON_WORKERS.some((name) => name.test(operation))) return
  report(
    new Error(
      `${chars} characters of a frame were ${done} on the main thread during “${operation}”: it belongs in a job (server/canvas/frames/frameChange/jobs.ts)`,
    ),
  )
}

function report(error: Error) {
  if (env.DOOP_WRITE_OUT_GUARD === 'throw') throw error
  /* the calls that led here, without how Node came to run them: that differs from turn to turn */
  const [, ...calls] = (error.stack ?? '').split('\n').filter((line) => !/ at async | \(node:/.test(line))
  const where = calls.join('\n')
  if (!reported.has(where)) {
    reported.add(where)
    console.error('[frames]', error)
  }
}
