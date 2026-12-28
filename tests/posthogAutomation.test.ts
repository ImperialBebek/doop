import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { desc, eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import { automationRuns, automations, tasks } from '../server/db/schema.ts'
import { isBanned } from '../server/accounts/auth.ts'
import {
  advanceRun,
  createAutomation,
  listRuns,
  updateAutomation,
  runAutomation,
  tick,
} from '../server/integrations/automations.ts'
import { connect, disconnect } from '../server/integrations/posthog/connection.ts'
import {
  evaluatePostHogWatch,
  insightsBrief,
  insightsSummary,
  watchReading,
} from '../server/integrations/posthog/automation.ts'
import { pageInsights } from '../server/integrations/posthog/insights.ts'
import { createImportedWebpageFrame } from '../server/imports/webpageImport.ts'
import { tasks as onBoard } from '../server/canvas/actions.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { store } from '../server/canvas/store.ts'
import * as persist from '../server/db/persist.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { exampleTrigger, incompleteReason, normalizeSteps, normalizeTrigger } from '../shared/automations.ts'
import {
  POSTHOG_WATCH_INTERVAL_MS,
  describePostHogWatch,
  type PostHogWatchTrigger,
} from '../shared/posthogAutomation.ts'
import type { Canvas } from '../shared/types.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: vi.fn() }))
vi.mock('../server/accounts/auth.ts', () => ({
  getUserName: vi.fn().mockResolvedValue('Owner'),
  isBanned: vi.fn().mockResolvedValue(false),
}))
vi.mock('../server/workspaces/allowance.ts', () => ({
  consumeResidentTask: vi.fn().mockResolvedValue({ ok: true, byoModel: true }),
  refundResidentTask: vi.fn(),
}))
/* the importer launches a browser; here the capture is simply unavailable,
   which the pull step must survive */
vi.mock('../server/imports/webpageImport.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/imports/webpageImport.ts')>()
  return { ...actual, createImportedWebpageFrame: vi.fn().mockRejectedValue(new Error('no browser here')) }
})

const KEY = 'phx_' + 'd'.repeat(40)
const owner = { id: 'owner', name: 'Owner' }
const PAGE = 'https://shop.example/pricing'
let upstream: Server
let base: string
let canvas: Canvas
let readings = 0
let denied = 0

/* one page's numbers: bounce 50%, exit 25%, 40% read past half, 9 rage clicks */
function answer(query: string, values: Record<string, unknown>): unknown[][] {
  if (query === 'SELECT 1') return [[1]]
  /* a page nobody visited: every read comes back empty */
  if (String(values.u1 ?? '').endsWith('/empty')) return query.includes('$pageleave') ? [[0, null, 0, 0, 0, 0]] : []
  if (query.includes('count(DISTINCT $session_id)')) return [[1200, 800, 800]]
  if (query.includes('FROM sessions')) return [[400, 0.5, 20, 200]]
  if (query.includes('$pageleave')) return [[200, 0.4, 150, 80, 30, 10]]
  /* nine in all: the label list below holds only the most frequent seven */
  if (query.includes("countIf(event = '$rageclick')")) return [[9, 3]]
  if (query.includes("'$rageclick', '$dead_click'"))
    return [
      ['$autocapture', 'Start trial', '/signup', 90, 70],
      ['$rageclick', 'Plan toggle', null, 7, 5],
      ['$dead_click', 'FAQ', null, 3, 3],
    ]
  if (query.includes('$prev_pageview_pathname')) return [['/signup', 60]]
  if (query.includes('session_replay_events')) return [['sess-1', '2026-10-30T10:00:00Z', 61400, 12, 0, 1]]
  return []
}

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.startsWith('/api/organizations/')) {
        res.end(JSON.stringify({ results: [{ id: 9, name: 'Shop' }] }))
        return
      }
      if (denied) {
        res.writeHead(denied)
        res.end()
        return
      }
      const { query, values } = JSON.parse(raw).query
      if (query.includes('count(DISTINCT $session_id)')) readings++
      res.end(JSON.stringify({ results: answer(query, values ?? {}) }))
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, resolve))
  base = `http://localhost:${(upstream.address() as AddressInfo).port}`
}, 30_000)

beforeEach(async () => {
  stubEnv('POSTHOG_ALLOW_PRIVATE_HOSTS', 'true')
  stubEnv('BETTER_AUTH_URL', 'https://doop.example')
  await db.delete(tasks)
  await db.delete(automationRuns)
  await db.delete(automations)
  await connect(owner.id, { host: base, key: KEY, projectId: '9' })
  readings = 0
  canvas = store.createCanvas('Pricing', owner.id)
})

afterEach(async () => {
  await persist.flush((id) => store.getFrame(id))
  unstubAllEnvs()
})

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
})

function importedFrame() {
  return store.createFrame(
    canvas.id,
    {
      name: 'shop.example/pricing',
      width: 1440,
      height: 3000,
      html: `<!doctype html><html><head><meta name="doop-import-source" content="${encodeURIComponent(`${PAGE}?utm=x`)}"></head><body>Pricing</body></html>`,
    },
    owner.name,
  )!
}

async function agentBrief(): Promise<string> {
  const [task] = await db.select().from(tasks).orderBy(desc(tasks.startedAt)).limit(1)
  return task?.status ?? ''
}

async function latestRun() {
  const [run] = await db.select().from(automationRuns).orderBy(desc(automationRuns.startedAt)).limit(1)
  return run
}

const agentStep = { type: 'agent', title: 'Redesign', prompt: 'Fix what the data says.', roles: ['doop'] }

describe('the PostHog pull step', () => {
  it('reads the page, links its imported frame and hands the reading to the agent', async () => {
    const frame = importedFrame()
    const automation = await createAutomation(owner.id, {
      name: 'Weekly',
      steps: [
        { type: 'pull', provider: 'posthog', url: PAGE, canvasId: canvas.id },
        { ...agentStep, canvasId: canvas.id },
      ],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const run = await runAutomation(automation.id)
    expect(run?.status).toBe('running')
    expect(run?.summary).toContain('1.2k visits · bounce 50% · 40% read past half · 9 rage clicks')
    expect(run?.summary).not.toContain('imported')
    expect(vi.mocked(createImportedWebpageFrame)).not.toHaveBeenCalled()
    /* the worker's next pass dispatches the agent step */
    await advanceRun(run!.id)
    const brief = await agentBrief()
    expect(brief).toContain(`PostHog reading for ${PAGE}`)
    expect(brief).toContain(`Imported source frame: https://doop.example/c/${canvas.id}?frame=${frame.id}`)
    expect(brief).toContain('Frustration: 9 rage clicks, 3 dead clicks in all.')
    expect(brief).toContain('Rage clicks (frustration):\n- "Plan toggle": 7')
    expect(brief).toContain('Fix what the data says.')
    expect(store.getCanvas(canvas.id)?.frames).toHaveLength(1)
  })

  it('strips query and fragment before importing a missing page, and goes on if capture fails', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Weekly',
      steps: [{ type: 'pull', provider: 'posthog', url: `${PAGE}?token=private#secret`, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const run = await runAutomation(automation.id)
    expect(run?.status).toBe('ok')
    expect(run?.summary).toContain('page could not be imported')
    expect(vi.mocked(createImportedWebpageFrame)).toHaveBeenCalledWith(
      expect.objectContaining({ canvasId: canvas.id, url: PAGE }),
    )
  })

  it.each([401, 403, 404])('asks for a fresh connection after the provider returns %i', async (status) => {
    const automation = await createAutomation(owner.id, {
      name: 'Revoked',
      steps: [{ type: 'pull', provider: 'posthog', url: PAGE, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    denied = status
    try {
      expect(await runAutomation(automation.id)).toMatchObject({ status: 'failed', failure: 'reconnect' })
    } finally {
      denied = 0
    }
  })

  it('stops with a reconnect when PostHog is gone', async () => {
    await disconnect(owner.id)
    const automation = await createAutomation(owner.id, {
      name: 'Weekly',
      steps: [{ type: 'pull', provider: 'posthog', url: PAGE, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const run = await runAutomation(automation.id)
    expect(run).toMatchObject({ status: 'failed', failure: 'reconnect', error: 'PostHog is not connected' })
  })
})

it('goes on with its card on the board when the request that started the run is undone', async () => {
  const automation = await createAutomation(owner.id, {
    name: 'Weekly',
    steps: [{ ...agentStep, canvasId: canvas.id }],
  })
  if (typeof automation === 'string') throw new Error(automation)
  /* the board is in memory already */
  expect(await onBoard(canvas.id)).toEqual([])
  const request = transaction(async () => {
    await runAutomation(automation.id)
    throw new Error('its commit was refused')
  })
  await expect(request).rejects.toThrow('its commit was refused')
  expect((await latestRun())?.status).toBe('running')
  const [card] = await db.select().from(tasks)
  expect(await onBoard(canvas.id)).toMatchObject([{ id: card!.id }])
})

describe('the PostHog watch trigger', () => {
  const watch = (threshold: number) => ({ type: 'posthog', url: PAGE, metric: 'bounce', threshold, days: 7 })

  it('is read on the interval and starts a run, with the reading in the brief, at most once per window', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Bounce watch',
      trigger: watch(40),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const created = Date.now()
    expect(automation.nextRunAt).toBeGreaterThanOrEqual(created + POSTHOG_WATCH_INTERVAL_MS - 1000)
    expect(automation.nextRunAt).toBeLessThanOrEqual(created + POSTHOG_WATCH_INTERVAL_MS + 1000)

    /* too early: nothing is read */
    expect(await tick(created)).toBe(0)
    expect(readings).toBe(0)

    const due = automation.nextRunAt! + 1
    expect(await tick(due)).toBe(1)
    await vi.waitFor(async () => expect(await agentBrief()).toContain('Scroll depth (200 visits)'))
    expect(readings).toBe(1)
    const run = (await latestRun())!
    expect(run.state?.summaries[0]).toBe(
      'PostHog: bounce rate on https://shop.example/pricing is 50% over 7 days (above 40%)',
    )
    expect(run.state?.briefs?.[0]).toContain(
      'Why this run started: bounce rate on the page is 50%, above the 40% line.',
    )
    const [row] = await db.select().from(automations).where(eq(automations.id, automation.id))
    expect(row?.nextRunAt).toBe(due + POSTHOG_WATCH_INTERVAL_MS)

    /* still above the line a reading later: the window has one run already,
       so PostHog is not even asked */
    expect(await tick(row!.nextRunAt! + 1)).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readings).toBe(1)
    expect(await db.select().from(automationRuns)).toHaveLength(1)

    /* a window later, the first run long done, it reads again */
    await db.update(automationRuns).set({ status: 'ok', endedAt: Date.now(), startedAt: Date.now() - 8 * 86_400_000 })
    expect(await tick(Date.now() + 3_600_000)).toBe(1)
    await vi.waitFor(async () => expect(await db.select().from(automationRuns)).toHaveLength(2))
    expect(readings).toBe(2)
  })

  it.each([401, 403, 404])('shows the owner a reconnect after %i and retries next interval', async (status) => {
    const automation = await createAutomation(owner.id, {
      name: 'Revoked',
      trigger: watch(40),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const first = automation.nextRunAt!
    denied = status
    try {
      expect(await tick(first)).toBe(1)
      await vi.waitFor(async () =>
        expect(await listRuns(owner.id, automation.id)).toMatchObject([
          { status: 'failed', failure: 'reconnect', error: expect.stringContaining('PostHog') },
        ]),
      )
      expect(await listRuns('someone-else', automation.id)).toBeUndefined()
      expect(await db.select().from(tasks)).toHaveLength(0)
      expect(await tick(first + POSTHOG_WATCH_INTERVAL_MS - 1)).toBe(0)
    } finally {
      denied = 0
    }
    expect(await tick(first + POSTHOG_WATCH_INTERVAL_MS)).toBe(1)
    await vi.waitFor(async () => expect(await agentBrief()).toContain('Scroll depth (200 visits)'))
    expect(await listRuns(owner.id, automation.id)).toMatchObject([{ status: 'running', failure: null }])
    expect(await tick(first + 2 * POSTHOG_WATCH_INTERVAL_MS)).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readings).toBe(1)
  })

  it('keeps only one warning and clears it even when the recovered reading stays below the line', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Quiet',
      trigger: watch(60),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    await disconnect(owner.id)
    const first = automation.nextRunAt!
    for (const due of [first, first + POSTHOG_WATCH_INTERVAL_MS]) {
      expect(await tick(due)).toBe(1)
      await vi.waitFor(async () =>
        expect(await listRuns(owner.id, automation.id)).toMatchObject([
          { startedAt: due, status: 'failed', failure: 'reconnect' },
        ]),
      )
    }
    const renamed = await updateAutomation(owner.id, automation.id, { name: 'Same watch' })
    expect(renamed).toMatchObject({ lastRun: { status: 'failed', failure: 'reconnect' } })
    if (!renamed || typeof renamed === 'string') throw new Error('rename failed')
    await connect(owner.id, { host: base, key: KEY, projectId: '9' })
    expect(await tick(renamed.nextRunAt!)).toBe(1)
    await vi.waitFor(async () => expect(await listRuns(owner.id, automation.id)).toEqual([]))
    expect(readings).toBe(1)
    expect(await db.select().from(tasks)).toHaveLength(0)
  })

  it('reads and stays quiet while the line is not crossed', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Bounce watch',
      trigger: watch(60),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    expect(await tick(automation.nextRunAt! + 1)).toBe(1)
    await vi.waitFor(() => expect(readings).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await db.select().from(automationRuns)).toHaveLength(0)
  })

  it('stays quiet when PostHog measured nothing the reading needs', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Unread watch',
      trigger: { ...watch(10), metric: 'unread', url: 'https://shop.example/empty' },
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    expect(await tick(automation.nextRunAt! + 1)).toBe(1)
    await vi.waitFor(() => expect(readings).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await db.select().from(automationRuns)).toHaveLength(0)
    const reading = await evaluatePostHogWatch(automation.trigger as PostHogWatchTrigger, { ownerId: owner.id })
    expect(reading.fired).toBe(false)
    expect(reading.summary).toBe(
      'PostHog: visits leaving before half the page on https://shop.example/empty has no measured visits over 7 days (the line is 10%)',
    )
  })

  it('discards an old reading when its watch changes during the request', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Editing',
      trigger: watch(40),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const reading = { fired: true, summary: 'old page', updatedAt: automation.updatedAt }
    let finish!: (value: typeof reading) => void
    const pending = new Promise<typeof reading>((resolve) => {
      finish = resolve
    })
    const attempt = pending.then((watched) => runAutomation(automation.id, { watched, windowMs: 86400000 }))
    const changed = await updateAutomation(owner.id, automation.id, { trigger: watch(95) })
    if (!changed || typeof changed === 'string') throw new Error('edit failed')
    finish(reading)
    expect(await attempt).toBeUndefined()
    expect(await runAutomation(automation.id, { watched: reading })).toBeUndefined()
    expect(await db.select().from(automationRuns)).toHaveLength(0)
    expect(await runAutomation(automation.id, { watched: { ...reading, updatedAt: changed.updatedAt } })).toBeTruthy()
  })

  it('does not request a scheduled reading for a suspended account', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Suspended',
      trigger: watch(95),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    const banned = vi.mocked(isBanned)
    banned.mockClear().mockResolvedValueOnce(true)
    try {
      expect(await tick(automation.nextRunAt! + 1)).toBe(1)
      await vi.waitFor(() => expect(banned).toHaveBeenCalledWith(owner.id))
      expect(readings).toBe(0)
    } finally {
      banned.mockReset().mockResolvedValue(false)
    }
  })

  it('refuses a second run in the window even when the first began while its reading was in flight', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Bounce watch',
      trigger: watch(40),
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    /* a run by hand, already finished */
    const byHand = await runAutomation(automation.id)
    expect(byHand?.id).toBeTruthy()
    await db.update(automationRuns).set({ status: 'ok', endedAt: Date.now() })
    const reading = { fired: true, summary: 'PostHog: bounce rate is 50%', updatedAt: automation.updatedAt }
    expect(await runAutomation(automation.id, { watched: reading, windowMs: 7 * 86_400_000 })).toBeUndefined()
    /* by hand again is still allowed */
    expect((await runAutomation(automation.id, { watched: reading }))?.id).toBeTruthy()
  })

  it('is not scheduled while incomplete, and a schedule run never starts it', async () => {
    const automation = await createAutomation(owner.id, {
      name: 'Bounce watch',
      trigger: { ...watch(40), url: '' },
      steps: [{ ...agentStep, canvasId: canvas.id }],
    })
    if (typeof automation === 'string') throw new Error(automation)
    expect(automation.nextRunAt).toBeNull()
    expect(incompleteReason(automation.steps, automation.trigger)).toBe('Enter the page to watch')
    expect(await runAutomation(automation.id, { scheduled: true })).toBeUndefined()
  })
})

describe('shapes', () => {
  it('refuses percentages above 100 without capping click counts', () => {
    const trigger = { type: 'posthog', url: PAGE, days: 7, metric: 'bounce', threshold: 150 }
    expect(typeof normalizeTrigger(trigger)).toBe('string')
    expect(normalizeTrigger({ ...trigger, threshold: 100 })).toMatchObject({ threshold: 100 })
    expect(normalizeTrigger({ ...trigger, metric: 'rage' })).toMatchObject({ threshold: 150 })
  })

  it('normalizes a watch trigger and refuses the rest', () => {
    expect(
      normalizeTrigger({
        type: 'posthog',
        url: ' shop.example/pricing ',
        metric: 'rage',
        threshold: '12.34',
        days: 14,
      }),
    ).toEqual({
      type: 'posthog',
      url: 'shop.example/pricing',
      metric: 'rage',
      threshold: 12.3,
      days: 14,
    })
    expect(normalizeTrigger({ type: 'posthog', metric: 'nope', threshold: -1, days: 3 })).toEqual({
      type: 'posthog',
      url: '',
      metric: 'bounce',
      threshold: 50,
      days: 7,
    })
    expect(typeof normalizeTrigger({ type: 'webhook' })).toBe('string')
    expect(exampleTrigger({ trigger: 'posthog' })).toMatchObject({ type: 'posthog', metric: 'rage', url: '' })
  })

  it('keeps a posthog pull step and knows what is missing', () => {
    const steps = normalizeSteps([{ type: 'pull', provider: 'posthog', url: 'https://shop.example/', canvasId: 'c1' }])
    expect(steps).toEqual([
      { id: 's1', type: 'pull', provider: 'posthog', url: 'https://shop.example/', canvasId: 'c1' },
    ])
    expect(incompleteReason([{ id: 's1', type: 'pull', provider: 'posthog', url: '', canvasId: 'c1' }])).toBe(
      'Enter the page to read in PostHog',
    )
    expect(incompleteReason([{ id: 's1', type: 'pull', provider: 'posthog', url: 'pricing', canvasId: 'c1' }])).toBe(
      'That doesn’t look like a page address',
    )
    expect(incompleteReason([], { type: 'posthog', url: 'not a page', metric: 'exit', threshold: 1, days: 1 })).toBe(
      'That doesn’t look like a page address',
    )
  })

  it('words a watch and reads every metric off one insight', async () => {
    expect(
      describePostHogWatch({
        type: 'posthog',
        url: 'https://shop.example/pricing/',
        metric: 'rage',
        threshold: 10,
        days: 7,
      }),
    ).toBe('rage clicks on /pricing passes 10')
    expect(describePostHogWatch({ type: 'posthog', url: 'shop.example', metric: 'exit', threshold: 55, days: 7 })).toBe(
      'exit rate on shop.example passes 55%',
    )
    const connection = (await import('../server/integrations/posthog/connection.ts')).getConnection(owner.id)
    const insights = await pageInsights((await connection)!, { url: PAGE, days: 7 })
    expect(watchReading('bounce', insights)).toBe(50)
    expect(watchReading('exit', insights)).toBe(25)
    expect(watchReading('unread', insights)).toBe(60)
    expect(watchReading('rage', insights)).toBe(9)
    expect(watchReading('dead', insights)).toBe(3)
    /* a share of nothing is no reading, never 100% */
    const empty = {
      ...insights,
      traffic: { pageviews: 0, visitors: 0, sessions: 0 },
      as_landing_page: { entries: 0, bounce_rate_pct: 0, median_session_seconds: 0 },
      scroll_depth: {
        ...insights.scroll_depth,
        measured_visits: 0,
        reached_pct: { '25': 0, '50': 0, '75': 0, '95': 0 },
      },
    }
    expect(watchReading('unread', empty)).toBeUndefined()
    expect(watchReading('bounce', empty)).toBeUndefined()
    expect(watchReading('exit', empty)).toBeUndefined()
    expect(insightsSummary(insights)).toBe('1.2k visits · bounce 50% · 40% read past half · 9 rage clicks')
    expect(insightsBrief(insights)).toContain('Next pages: /signup (60).')
  })
})
