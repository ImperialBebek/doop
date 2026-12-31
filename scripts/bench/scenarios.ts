/* The bench's scenarios: what people and agents wait on, timed against a real server over HTTP,
   WebSocket and MCP, the way the browser and agents reach it. Each runs a few warm-up rounds first
   (unrecorded), then enough rounds for a steady median and p95. */
import { socketText } from '../../server/lib/socketText.ts'
import WebSocket from 'ws'
import { COMPOSES_HEADER } from '../../shared/frameCompose.ts'
import { Client, type Server } from '../../tests/harness.ts'
import { BENCH_PASSWORD, type Seed } from './seed.ts'
import { ICON_FRAME, ICON_TITLE, SCREENS, screenHeading, screenName } from './component-canvas.ts'
import { loop, mcpCall, memory, propagationIdle, serverCpu, signedIn, type Row } from './server.ts'

const AGENT = 'Bench Agent'
/** unrecorded rounds first, so the first timed one is not also the first run of that code */
const WARM_UP = 3
const ROUNDS = 30
/** rounds of the quick scenarios (tens of ms each), for a steadier CPU figure */
const QUICK_ROUNDS = 60
/** probe canvases the cold opens use up, warm-up included */
export const PROBES = WARM_UP + ROUNDS

interface InitFrame {
  id: string
  name: string
  updatedAt: number
  html?: string
}

interface Room {
  ws: WebSocket
  frames: InitFrame[]
}

/** Join a canvas's room as the editor does, resolving on its first full state (`init`). */
function join(server: Server, client: Client, canvasId: string, frameViews = false): Promise<Room> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error(`no init from ${canvasId} within 60 s`))
    }, 60_000)
    ws.on('open', () =>
      ws.send(
        JSON.stringify({
          type: 'join',
          canvasId,
          clientId: `bench-${Math.random().toString(36).slice(2)}`,
          name: 'bench',
          kind: 'user',
          pagesOnDemand: true,
          composesFrames: true,
          ...(frameViews ? { frameViews: { mode: 'source', version: 1, ifEnabled: true } } : {}),
        }),
      ),
    )
    const onMessage = (data: WebSocket.RawData) => {
      const text = socketText(data)
      if (!text.startsWith('{"type":"init"')) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      const init = JSON.parse(text) as { canvas: { frames: InitFrame[] } }
      resolve({ ws, frames: init.canvas.frames })
    }
    ws.on('message', onMessage)
    ws.on('close', (code) => {
      clearTimeout(timer)
      reject(new Error(`room closed on ${canvasId}: ${code}`))
    })
    ws.on('error', () => {})
  })
}

function leave(room: Room): Promise<void> {
  return new Promise((resolve) => {
    room.ws.removeAllListeners('close')
    room.ws.once('close', () => resolve())
    room.ws.close()
  })
}

/** Open a canvas as the editor does: its room's first full state, and the canvas's fonts beside it. */
async function open(server: Server, client: Client, canvasId: string): Promise<{ ms: number; room: Room }> {
  const started = performance.now()
  const [fonts, room] = await Promise.all([
    client.get(`/api/canvases/${canvasId}/fonts`),
    join(server, client, canvasId),
  ])
  if (!fonts.ok) throw new Error(`fonts of ${canvasId}: ${fonts.status}`)
  await fonts.arrayBuffer()
  return { ms: performance.now() - started, room }
}

interface Rounds {
  /** unrecorded rounds first, `WARM_UP` unless said */
  warmUp?: number
  /** run before each round (warm-up rounds included) and outside its measure: a round with
   *  either is measured alone, from after its setup to before its cleanup */
  setup?: (i: number) => Promise<void>
  cleanup?: (i: number) => Promise<void>
}

/** Let the server's queued writes land and collect its heap, so a scenario pays for neither the
 *  writes nor the garbage of the one before; run `warmUp` unrecorded rounds, then time `rounds`
 *  rounds, with the server CPU time they took and how its event loop fared meanwhile (the share of
 *  the time it was busy, its worst delay). A round that returns a number timed itself (the part of
 *  it a person waits on), and that is its value instead. Rounds with a setup or a cleanup are each
 *  measured on their own, after the writes and garbage of their setup are gone too. */
async function measure(
  server: Server,
  env: Record<string, string>,
  rounds: number,
  round: (i: number) => Promise<number | void>,
  { warmUp = WARM_UP, setup, cleanup }: Rounds = {},
): Promise<{ values: number[]; cpu: number; busy: number; delay: number }> {
  await server.settleWrites()
  await memory(env)
  const values: number[] = []
  const timed = async (i: number) => {
    const started = performance.now()
    const own = await round(i)
    if (i >= 0) values.push(typeof own === 'number' ? own : performance.now() - started)
  }
  const spent = { cpu: 0, active: 0, idle: 0, delay: 0 }
  /* the server's CPU time and event loop over `run` */
  const window = async (run: () => Promise<void>) => {
    await loop(env)
    const cpuBefore = await serverCpu(env)
    await run()
    spent.cpu += (await serverCpu(env)) - cpuBefore
    const { active, idle, delay } = await loop(env)
    spent.active += active
    spent.idle += idle
    spent.delay = Math.max(spent.delay, delay)
  }
  if (setup || cleanup)
    for (let k = 0; k < warmUp + rounds; k++) {
      const i = k < warmUp ? -1 - k : k - warmUp
      await setup?.(i)
      await server.settleWrites()
      await memory(env)
      if (i < 0) await timed(i)
      else await window(() => timed(i))
      await cleanup?.(i)
    }
  else {
    for (let i = 0; i < warmUp; i++) await round(-1 - i)
    await window(async () => {
      for (let i = 0; i < rounds; i++) await timed(i)
    })
  }
  return {
    values,
    cpu: spent.cpu / rounds,
    busy: spent.active / (spent.active + spent.idle),
    delay: spent.delay,
  }
}

export async function scenarios(server: Server, env: Record<string, string>, seed: Seed): Promise<Row[]> {
  const person = await signedIn(server, 'sign-in', { email: seed.email, password: BENCH_PASSWORD })
  const rows: Row[] = []
  const row = async (name: string, rounds: number, round: (i: number) => Promise<number | void>, options?: Rounds) => {
    rows.push({ name, unit: 'ms', ...(await measure(server, env, rounds, round, options)) })
  }
  /* the open alone is timed; closing the room afterwards is not (its server CPU still counts) */
  const visit = async (canvasId: string) => {
    const { ms, room } = await open(server, person, canvasId)
    await leave(room)
    return ms
  }

  /* cold: each probe canvas opened for the first time since boot; warm: the same ones again */
  const probes = [...seed.probes]
  const nextProbe = () => {
    const id = probes.shift()
    if (!id) throw new Error('out of probe canvases')
    return id
  }
  await row('cold open (60 frames)', ROUNDS, () => visit(nextProbe()))
  await row(`cold open, large (${seed.largeFrames} frames)`, seed.large.length, (i) => visit(seed.large[i]!), {
    warmUp: 0,
  })
  await row('warm open', ROUNDS, (i) => visit(seed.probes[(i + seed.probes.length) % seed.probes.length]!))

  /* the same person in two tabs: one edits a frame, the other hears of it */
  const canvasId = seed.probes[0]!
  const editor = await join(server, person, canvasId)
  const viewer = await join(server, person, canvasId)
  const frame = editor.frames
    .filter((f) => f.html !== undefined)
    .sort((a, b) => Math.abs(a.html!.length - 6_000) - Math.abs(b.html!.length - 6_000))[0]
  if (!frame?.html) throw new Error('no frame with HTML on the opened page')
  const html = frame.html
  await row('edit reaches a second client', QUICK_ROUNDS, async (i) => {
    const heard = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        viewer.ws.off('message', onMessage)
        reject(new Error(`the second client never heard edit ${i} within 10 s`))
      }, 10_000)
      const onMessage = (data: WebSocket.RawData) => {
        const text = socketText(data)
        if (!text.startsWith('{"type":"frame:updated"') || !text.includes(frame.id)) return
        clearTimeout(timer)
        viewer.ws.off('message', onMessage)
        resolve()
      }
      viewer.ws.on('message', onMessage)
    })
    /* a failed save rejects below; this keeps the timer's rejection from going unhandled meanwhile */
    heard.catch(() => {})
    const saved = await person.patch(`/api/frames/${frame.id}`, {
      html: html.replace('</body>', `<p>edit ${i}</p></body>`),
    })
    if (!saved.ok) throw new Error(`edit failed: ${saved.status} ${await saved.text()}`)
    await heard
  })
  await leave(editor)
  await leave(viewer)

  const key = seed.agentKey
  await row('agent get_canvas', QUICK_ROUNDS, async () => {
    await mcpCall(server, key, 'get_canvas', { canvas_id: canvasId, agent_name: AGENT })
  })
  /* a component tool: the path that reads other canvases' access (libraries, sources) */
  await row('agent list_components', QUICK_ROUNDS, async () => {
    await mcpCall(server, key, 'list_components', { canvas_id: canvasId, agent_name: AGENT })
  })
  /* an agent's stream: create_frame (its own row), then eight append_frame_html calls into it */
  const STREAMS = 15
  const frameIds: string[] = []
  await row('agent create_frame', STREAMS, async (i) => {
    const made = await mcpCall(server, key, 'create_frame', {
      canvas_id: canvasId,
      name: `Streamed ${i}`,
      html: '',
      width: 1440,
      height: 1024,
      agent_name: AGENT,
    })
    const frameId = /"id":\s*"([^"]+)"/.exec(made)?.[1]
    if (!frameId) throw new Error(`create_frame gave no id: ${made.slice(0, 200)}`)
    frameIds.push(frameId)
  })
  const chunks: number[] = []
  const streams = await measure(server, env, STREAMS, async (stream) => {
    const frameId = frameIds[(stream + frameIds.length) % frameIds.length]!
    for (const [i, chunk] of streamChunks(stream).entries()) {
      const started = performance.now()
      await mcpCall(server, key, 'append_frame_html', {
        frame_id: frameId,
        html_chunk: chunk,
        ...(i === 0 ? { start: true } : {}),
        ...(i === 7 ? { done: true } : {}),
        agent_name: AGENT,
      })
      if (stream >= 0) chunks.push(performance.now() - started)
    }
  })
  /* a round is a whole stream: its CPU over its eight calls */
  rows.push({
    ...streams,
    name: 'agent append_frame_html (one chunk)',
    unit: 'ms',
    values: chunks,
    cpu: streams.cpu / 8,
  })

  await row('home list', QUICK_ROUNDS, async () => {
    const answers = await Promise.all([person.get('/api/canvases'), person.get('/api/workspaces')])
    for (const res of answers) {
      if (!res.ok) throw new Error(`home list: ${res.status}`)
      await res.arrayBuffer()
    }
  })

  /* a component's earlier revisions, as the editor's history and get_component ask for them: the first
     read on each probe canvas (the warm-up on the edited one) */
  const shown = (await (await person.get(`/api/canvases/${canvasId}`)).json()) as { components?: { id: string }[] }
  const componentId = shown.components?.[0]?.id
  if (!componentId) throw new Error('the probe canvas has no component')
  await row('component revisions (first read)', ROUNDS, async (i) => {
    const probe = i < 0 ? canvasId : seed.probes[1 + i]!
    const res = await person.get(`/api/canvases/${probe}/components/${componentId}/revisions`)
    if (!res.ok) throw new Error(`revisions of ${probe}: ${res.status}`)
    await res.arrayBuffer()
  })
  await row('home activity', QUICK_ROUNDS, async () => {
    const res = await person.get('/api/home/activity')
    if (!res.ok) throw new Error(`home activity: ${res.status}`)
    await res.arrayBuffer()
  })
  /* the Activity tab as it opens: a canvas's newest lines, read from the table */
  await row('activity tab', QUICK_ROUNDS, async (i) => {
    const probe = seed.probes[(i + seed.probes.length) % seed.probes.length]!
    const res = await person.get(`/api/canvases/${probe}/activity`)
    if (!res.ok) throw new Error(`activity of ${probe}: ${res.status}`)
    await res.arrayBuffer()
  })

  const end = await memory(env)
  rows.push({ name: 'heap at the end', unit: 'MB', values: [end.heap] })
  rows.push({ name: 'RSS at the end', unit: 'MB', values: [end.rss] })
  rows.push(...(await componentScenarios(server, env, seed)))
  return rows
}

/* ------------------------------------------------------------ the component-heavy canvas */

/** rounds of the component rows: seconds each, so fewer, each on a canvas of its own */
const COMPONENT_WARM_UP = 1
const COMPONENT_ROUNDS = 5
/** copies of the component-heavy canvas the rows use up: one per round of the five rows that open
 *  or change one, warm-up included, and one kept open for the reads */
export const COMPONENT_COPIES = 5 * (COMPONENT_WARM_UP + COMPONENT_ROUNDS) + 1

/* Each round opens or changes a fresh copy of the component canvas. The benchmark opens the page in
   its setup where it needs the canvas's frames in memory (a person on its page),
   and deletes the copy afterwards, so the server holds one such canvas at a time. */
async function componentScenarios(server: Server, env: Record<string, string>, seed: Seed): Promise<Row[]> {
  const owner = await signedIn(server, 'sign-in', { email: seed.componentAccount.email, password: BENCH_PASSWORD })
  const key = seed.componentAccount.agentKey
  const rows: Row[] = []
  const row = async (name: string, rounds: number, round: (i: number) => Promise<number | void>, options?: Rounds) => {
    rows.push({ name, unit: 'ms', ...(await measure(server, env, rounds, round, options)) })
  }
  const copies = [...seed.componentCanvases]
  const nextCopy = () => {
    const id = copies.shift()
    if (!id) throw new Error('out of component canvas copies')
    return id
  }
  const frameNamed = (room: Room, name: string) => {
    const frame = room.frames.find((f) => f.name === name)
    if (frame?.html === undefined) throw new Error(`no frame "${name}" with HTML on the opened page`)
    return frame as InitFrame & { html: string }
  }
  const remove = async (canvasId: string) => {
    const res = await owner.req(`/api/canvases/${canvasId}`, { method: 'DELETE' })
    if (!res.ok) throw new Error(`deleting ${canvasId}: ${res.status} ${await res.text()}`)
  }
  /* a round on a copy a person has open: joined in its setup, left and deleted in its cleanup */
  let canvasId = ''
  let room: Room | undefined
  const opened: Rounds = {
    warmUp: COMPONENT_WARM_UP,
    setup: async () => {
      canvasId = nextCopy()
      room = await join(server, owner, canvasId)
    },
    cleanup: async () => {
      if (room) await leave(room)
      room = undefined
      await remove(canvasId)
    },
  }
  const openRoom = () => {
    if (!room) throw new Error('no room open')
    return room
  }

  /* what one open component canvas holds: the heap after it is opened, less the heap before */
  await server.settleWrites()
  const before = await memory(env)
  const held = nextCopy()
  const heldRoom = (await open(server, owner, held)).room
  const after = await memory(env)
  const iconFrame = frameNamed(heldRoom, ICON_FRAME)

  await row('components: agent get_frame (84 icons)', ROUNDS, async () => {
    await mcpCall(server, key, 'get_frame', { frame_id: iconFrame.id, agent_name: AGENT })
  })
  await row(
    'components: agent get_frame (84 icons, expand_components)',
    COMPONENT_ROUNDS * 2,
    async () => {
      await mcpCall(server, key, 'get_frame', { frame_id: iconFrame.id, expand_components: true, agent_name: AGENT })
    },
    { warmUp: COMPONENT_WARM_UP },
  )
  await leave(heldRoom)
  await remove(held)

  /* cold: as "cold open", a copy opened for the first time since boot; deleted once left */
  await row(
    `components: cold open (${SCREENS + 1} frames)`,
    COMPONENT_ROUNDS,
    async () => {
      canvasId = nextCopy()
      const { ms, room: visited } = await open(server, owner, canvasId)
      await leave(visited)
      return ms
    },
    { warmUp: COMPONENT_WARM_UP, cleanup: () => remove(canvasId) },
  )

  /* as the editor does since it renders frames itself: the room without their HTML, then every
     frame's source, a few to a request (src/lib/frameWindow.ts) */
  await row(
    'components: cold open, sources only',
    COMPONENT_ROUNDS,
    async () => {
      canvasId = nextCopy()
      const started = performance.now()
      const visited = await join(server, owner, canvasId, true)
      let left = visited.frames.map((frame) => frame.id)
      while (left.length) {
        const query = left.slice(0, 32).map((id) => `frameId=${id}`)
        const res = await owner.get(
          `/api/canvases/${canvasId}/frame-views?${query.join('&')}&mode=source&version=1&renderer=worker`,
        )
        if (!res.ok) throw new Error(`frame views of ${canvasId}: ${res.status}`)
        const { views } = (await res.json()) as { views: { frameId: string; kind: string }[] }
        const failed = views.find((view) => view.kind !== 'source' && view.kind !== 'expanded')
        if (failed || !views.length) throw new Error(`a frame came as ${failed?.kind ?? 'nothing'}`)
        const read = new Set(views.map((view) => view.frameId))
        left = left.filter((id) => !read.has(id))
      }
      const ms = performance.now() - started
      await leave(visited)
      return ms
    },
    { warmUp: COMPONENT_WARM_UP, cleanup: () => remove(canvasId) },
  )

  /* An agent changes Icon's markup, and every frame in memory that uses it is
     rendered again in the background (server/canvas/frames/propagation.ts, `propagateIntoFrame`), one frame a
     tick, after the reply. The round ends when that queue is empty, read by the server's own probe:
     the one signal that covers every frame, whether its turn rendered it, found nothing to change
     or was skipped over its work budget. The room's frame:updated messages miss the last two */
  await row(
    'components: agent update_component Icon, until settled',
    COMPONENT_ROUNDS,
    async () => {
      await mcpCall(server, key, 'update_component', {
        canvas_id: canvasId,
        component: 'Icon',
        find: `>${ICON_TITLE}</title>`,
        replace: `>${ICON_TITLE} glyph</title>`,
        agent_name: AGENT,
      })
      await propagationIdle(env)
    },
    opened,
  )

  /* agents at work on the page at once: an edit to each screen, all sent together */
  await row(
    `components: agent burst of ${SCREENS} edit_frame_html`,
    COMPONENT_ROUNDS,
    async () => {
      const page = openRoom()
      await Promise.all(
        Array.from({ length: SCREENS }, (_, i) =>
          mcpCall(server, key, 'edit_frame_html', {
            frame_id: frameNamed(page, screenName(i)).id,
            old_str: screenHeading(i),
            new_str: `${screenHeading(i)}, edited`,
            agent_name: AGENT,
          }),
        ),
      )
    },
    opened,
  )

  /* Save the same editable screen heading as the browser benchmark. The editor protects
     text inside linked copies and sends the frame source through src/lib/api.ts updateFrame. */
  await row(
    'components: browser save (screen heading)',
    COMPONENT_ROUNDS,
    async (i) => {
      const frame = frameNamed(openRoom(), screenName(0))
      const heading = screenHeading(0)
      const edited = frame.html.replace(heading, `Edited ${i}`)
      if (edited === frame.html) throw new Error(`no heading in ${frame.name}`)
      const saved = await owner.req(`/api/frames/${frame.id}`, {
        method: 'PATCH',
        headers: { [COMPOSES_HEADER]: '1' },
        body: JSON.stringify({ html: edited, expectedUpdatedAt: frame.updatedAt }),
      })
      if (!saved.ok) throw new Error(`save failed: ${saved.status} ${await saved.text()}`)
      await saved.arrayBuffer()
    },
    opened,
  )

  rows.push({ name: 'components: heap one open canvas adds', unit: 'MB', values: [after.heap - before.heap] })
  return rows
}

/** Eight sections of about 2 KB, the way an agent streams a page. */
function streamChunks(seed: number): string[] {
  const section = (i: number) =>
    `<section style="padding: 64px; display: grid; gap: 16px"><h2>Section ${i} of stream ${seed}</h2>${Array.from(
      { length: 6 },
      (_, j) =>
        `<p>Plans that grow with the team: every seat gets the canvas, the agents and the history, and billing follows what you use, paragraph ${j}.</p>`,
    ).join('')}</section>`
  return Array.from({ length: 8 }, (_, i) => {
    const head =
      i === 0
        ? '<!doctype html><html><head><style>body { margin: 0; font-family: Inter, sans-serif }</style></head><body>'
        : ''
    const tail = i === 7 ? '</body></html>' : ''
    return `${head}${section(i)}${tail}`
  })
}

/* ------------------------------------------------------------ the table */

function percentile(sorted: number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? NaN
}

function format(value: number, unit: Row['unit']): string {
  const digits = unit === 'ms' && value < 100 ? 1 : 0
  return `${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${unit}`
}

/** One Markdown table: each scenario's rounds, median, p95, server CPU per round, and the share of
 *  the row's time the server's event loop was busy and its worst delay. */
export function table(rows: Row[]): string {
  const lines = [
    '| scenario | n | median | p95 | server CPU | loop busy | worst loop delay |',
    '| --- | --: | --: | --: | --: | --: | --: |',
  ]
  for (const row of rows) {
    const sorted = [...row.values].sort((a, b) => a - b)
    const cpu = row.cpu === undefined ? '' : format(row.cpu, 'ms')
    const busy = row.busy === undefined ? '' : `${Math.round(row.busy * 100)} %`
    const delay = row.delay === undefined ? '' : format(row.delay, 'ms')
    lines.push(
      `| ${row.name} | ${sorted.length} | ${format(percentile(sorted, 0.5), row.unit)} | ${format(percentile(sorted, 0.95), row.unit)} | ${cpu} | ${busy} | ${delay} |`,
    )
  }
  return lines.join('\n')
}
