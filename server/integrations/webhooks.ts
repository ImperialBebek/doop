import { env } from '../env.ts'
import { createHmac } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { and, desc, eq, getTableColumns, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '../db/index.ts'
import { canvases, webhooks as table } from '../db/schema.ts'
import { keep } from '../db/writes/journal.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import { reportError } from '../ops/errorReports.ts'
import { store } from '../canvas/store.ts'
import { durableHolders, hasDurableCanvasAccess } from '../workspaces/access.ts'
import { canvasLink, commentLink, frameLink, settingsLink } from '../lib/links.ts'
import * as authSchema from '../db/authSchema.ts'
import { mailerConfigured, sendMail } from '../ops/mailer.ts'
import { InputError } from '../http/inputError.ts'
import {
  MAX_AGENT_WEBHOOKS_PER_CANVAS,
  WEBHOOK_EVENTS,
  type WebhookDeliveryResult,
  type WebhookEventType,
  type WebhookInfo,
} from '../../shared/webhooks.ts'
import type { CanvasEvent } from '../canvas/events.ts'
import type { AgentTask, Canvas, ElementComment, Frame } from '../../shared/types.ts'

/**
 * Outbound webhooks: the push counterpart of polling get_comments over MCP.
 * A person registers a URL and the events they care about; doop POSTs each
 * matching event on every canvas that person durably has access to (owner,
 * invited member, workspace member — the same rule as design-sync keys, so
 * a share-link visit never subscribes anyone to a canvas for good).
 *
 * Deliveries are signed (X-Doop-Signature, HMAC-SHA256 over
 * `<timestamp>.<body>` with the hook's secret) and retried a few times from
 * memory on failure. There is no durable queue: an event that fails every
 * retry is dropped, and a hook that fails DISABLE_AFTER_FAILURES times in a
 * row pauses itself until re-enabled. Delivery health is kept on the row.
 *
 * The URL is user input the server will connect to, so it is screened for
 * loopback, link-local and private ranges — at registration and again at
 * every delivery (DNS can change) — unless the operator opts in with
 * WEBHOOK_ALLOW_PRIVATE_URLS=true (a self-host whose n8n lives on the same
 * Docker network). Redirects are never followed for the same reason.
 *
 * Agents make hooks too (MCP `create_webhook`, server/agents/mcp/tools/webhooks.ts), with
 * less reach than a person's: one canvas only (`canvasId`), at most
 * MAX_AGENT_WEBHOOKS_PER_CANVAS of them there, marked with the agent's name
 * (`createdByAgent`), and the owner is emailed when one is made. An agent
 * reads text other people wrote, so a hook it was talked into must not
 * stream every canvas the account can reach, nor go unnoticed. An agent
 * sees, tests and removes only the hooks on the canvas it names; account-wide
 * hooks are Settings' alone.
 */

export const MAX_WEBHOOKS = 10
export const RETRY_DELAYS_MS = [10_000, 60_000, 5 * 60_000]
export const DISABLE_AFTER_FAILURES = 100
const TIMEOUT_MS = 10_000
const USER_AGENT = 'doop-webhooks/1'
const allowPrivate = () => env.WEBHOOK_ALLOW_PRIVATE_URLS

type WebhookRow = typeof table.$inferSelect

/** A hook's row with the name of the canvas it is scoped to: null for an account-wide hook or a canvas that is gone. */
const withCanvasName = {
  ...getTableColumns(table),
  canvasName: sql<string | null>`(select ${canvases.name} from ${canvases} where ${canvases.id} = ${table.canvasId})`,
}

/** A hook as its owner and their agents see it: without the secret. */
function info({ userId: _userId, secret: _secret, ...rest }: WebhookRow & { canvasName: string | null }): WebhookInfo {
  return { ...rest, events: normalizeEvents(rest.events) }
}

function normalizeEvents(list: unknown): WebhookEventType[] {
  if (!Array.isArray(list)) return []
  const known = new Set<string>(WEBHOOK_EVENTS)
  return [...new Set(list.filter((e): e is WebhookEventType => typeof e === 'string' && known.has(e)))]
}

/* ------------------------------------------------------------------ */
/* URL screening                                                       */
/* ------------------------------------------------------------------ */

const PRIVATE_MSG =
  'that address is private to the server’s own network — the operator can allow it with WEBHOOK_ALLOW_PRIVATE_URLS=true'

function privateV4(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number)
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/** Loopback, link-local, unique-local, carrier-grade NAT and RFC 1918 — the
 *  addresses a webhook must not reach from inside the deployment. Anything
 *  that is not an IP literal counts as private: it is not an address. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip)
  if (version === 4) return privateV4(ip)
  if (version !== 6) return true
  const lower = ip.toLowerCase()
  if (lower === '::' || lower === '::1') return true
  /* IPv4-mapped, in both spellings: the WHATWG URL parser serialises
     [::ffff:127.0.0.1] as [::ffff:7f00:1], so the dotted form alone would
     wave a bracketed loopback through */
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (dotted) return privateV4(dotted[1] ?? '')
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex) {
    const hi = parseInt(hex[1] ?? '0', 16)
    const lo = parseInt(hex[2] ?? '0', 16)
    return privateV4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`)
  }
  const first = parseInt(lower.split(':')[0] || '0', 16)
  if ((first & 0xfe00) === 0xfc00) return true // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true // fe80::/10
  return false
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '')
}

/** Why a URL may not be a webhook target, or null when its syntax is fine.
 *  `targetProblem` goes on to check where the name points. */
export function urlProblem(raw: string): string | null {
  if (raw.length > 2_000) return 'that URL is too long'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'that is not a valid URL'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'the URL must start with https:// or http://'
  if (url.username || url.password) return 'credentials in the URL are not supported — use a secret path or header'
  if (allowPrivate()) return null
  const host = hostOf(url)
  if (host === 'localhost' || host.endsWith('.localhost')) return PRIVATE_MSG
  if (isIP(host) && isPrivateAddress(host)) return PRIVATE_MSG
  return null
}

export async function targetProblem(raw: string): Promise<string | null> {
  const syntax = urlProblem(raw)
  if (syntax || allowPrivate()) return syntax
  const host = hostOf(new URL(raw))
  if (isIP(host)) return null
  let addresses: { address: string }[]
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    return 'that host name does not resolve'
  }
  if (!addresses.length) return 'that host name does not resolve'
  return addresses.some((a) => isPrivateAddress(a.address)) ? PRIVATE_MSG : null
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

/** A hook of this account; with `canvasId`, only one scoped to that canvas: an agent's reach. */
const owned = (userId: string, id: string, canvasId?: string) =>
  and(eq(table.id, id), eq(table.userId, userId), canvasId === undefined ? undefined : eq(table.canvasId, canvasId))

/** The account's hooks, newest first; with `canvasId`, those scoped to that canvas: what an agent working there sees. */
export async function listWebhooks(userId: string, canvasId?: string): Promise<WebhookInfo[]> {
  const rows = await db
    .select(withCanvasName)
    .from(table)
    .where(and(eq(table.userId, userId), canvasId === undefined ? undefined : eq(table.canvasId, canvasId)))
    .orderBy(desc(table.createdAt))
  return rows.map(info)
}

async function checkedInput(input: { url?: string; events?: unknown }) {
  const url = input.url?.trim()
  if (url !== undefined) {
    const problem = await targetProblem(url)
    if (problem) throw new InputError(problem)
  }
  const events = input.events === undefined ? undefined : normalizeEvents(input.events)
  if (events && !events.length) throw new InputError('pick at least one event')
  return { url, events }
}

interface NewWebhook {
  url: string
  events: unknown
  /** An agent's hook: the canvas it is scoped to and the agent's name. */
  agent?: { canvasId: string; name: string }
}

/** The secret leaves the server here and in `rotateWebhookSecret` — the
 *  settings page shows it once. */
export async function createWebhook(userId: string, input: NewWebhook): Promise<{ info: WebhookInfo; secret: string }> {
  const { url, events } = await checkedInput(input)
  if (!url || !events) throw new InputError('a URL and at least one event are required')
  const { agent } = input
  const secret = `whsec_${nanoid(32)}`
  keep()
  const hook = await mustSave(
    'webhooks.write',
    db.transaction(async (tx) => {
      /* one at a time for an account, so two requests cannot both take the last place */
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`webhooks:${userId}`}))`)
      const has = await tx.select({ canvasId: table.canvasId }).from(table).where(eq(table.userId, userId))
      if (has.length >= MAX_WEBHOOKS)
        throw new InputError(`you can have ${MAX_WEBHOOKS} webhooks — remove one you no longer use`)
      if (agent && has.filter((h) => h.canvasId === agent.canvasId).length >= MAX_AGENT_WEBHOOKS_PER_CANVAS)
        throw new InputError(
          `a canvas can have ${MAX_AGENT_WEBHOOKS_PER_CANVAS} webhooks made by agents — delete one with delete_webhook first`,
        )
      const [row] = await tx
        .insert(table)
        .values({
          id: nanoid(10),
          userId,
          url,
          secret,
          events,
          createdAt: Date.now(),
          canvasId: agent?.canvasId,
          createdByAgent: agent?.name,
        })
        .returning(withCanvasName)
      return row!
    }),
  )
  if (agent) void emailAgentWebhook(hook, { id: agent.canvasId, name: hook.canvasName ?? '' })
  return { info: info(hook), secret }
}

/** Tells the owner an agent made a hook on their account: where events now
 *  go and how to remove it, since they may not have asked for it. */
export function agentWebhookEmail(
  person: { name: string; email: string },
  hook: Pick<WebhookRow, 'url' | 'events' | 'createdByAgent'>,
  canvas: { id: string; name: string },
) {
  return {
    to: person.email,
    subject: `${hook.createdByAgent ?? 'An agent'} added a webhook to ${canvas.name || 'a canvas'}`,
    text: `Hi ${person.name || 'there'},\n\nYour agent “${hook.createdByAgent ?? 'unknown'}” added a webhook on ${canvas.name || 'your canvas'} (${canvasLink(canvas.id)}). From now on doop sends these events on that canvas to ${hook.url}:\n\n  ${hook.events.join('\n  ')}\n\nIf you did not ask for this, remove it under Settings → Webhooks:\n${settingsLink('webhooks')}\n`,
  }
}

async function emailAgentWebhook(hook: WebhookRow, canvas: { id: string; name: string }): Promise<void> {
  if (!mailerConfigured) return
  try {
    const [person] = await db
      .select({ name: authSchema.user.name, email: authSchema.user.email })
      .from(authSchema.user)
      .where(eq(authSchema.user.id, hook.userId))
    if (person) await sendMail(agentWebhookEmail(person, hook, canvas))
  } catch (err) {
    console.error('[webhooks] agent webhook email failed', err)
  }
}

export async function updateWebhook(
  userId: string,
  id: string,
  patch: { url?: string; events?: unknown; enabled?: boolean },
): Promise<WebhookInfo | undefined> {
  const { url, events } = await checkedInput(patch)
  const [hook] = await mustSave(
    'webhooks.write',
    db
      .update(table)
      .set({
        url,
        events,
        enabled: patch.enabled,
        /* switching a paused hook back on is a fresh start for its health */
        ...(patch.enabled && { failures: 0, lastError: null }),
      })
      .where(owned(userId, id))
      .returning(withCanvasName),
  )
  return hook && info(hook)
}

export async function deleteWebhook(userId: string, id: string, canvasId?: string): Promise<boolean> {
  keep()
  const gone = await mustSave(
    'webhooks.write',
    db
      .delete(table)
      .where(owned(userId, id, canvasId))
      .returning({ id: table.id }),
  )
  return gone.length > 0
}

export async function rotateWebhookSecret(userId: string, id: string): Promise<string | undefined> {
  const secret = `whsec_${nanoid(32)}`
  const [hook] = await mustSave(
    'webhooks.write',
    db.update(table).set({ secret }).where(owned(userId, id)).returning({ id: table.id }),
  )
  return hook && secret
}

/* ------------------------------------------------------------------ */
/* Payloads                                                            */
/* ------------------------------------------------------------------ */

function publicComment(c: ElementComment) {
  return {
    id: c.id,
    /* an element comment names its frame; a canvas comment its page and point */
    frameId: c.frameId ?? null,
    pageId: c.pageId ?? null,
    x: c.x ?? null,
    y: c.y ?? null,
    parentId: c.parentId ?? null,
    from: c.from,
    text: c.text,
    at: c.at,
    forAgent: c.forAgent ?? false,
    targetAgent: c.targetAgent ?? null,
    resolvedBy: c.resolvedBy ?? null,
    resolvedAt: c.resolvedAt ?? null,
    url: commentLink(c),
  }
}

/** Geometry and name — never the HTML, which can be megabytes. */
function publicFrame(f: Frame) {
  return { id: f.id, name: f.name, x: f.x, y: f.y, width: f.width, height: f.height, url: frameLink(f.canvasId, f.id) }
}

function publicTask(t: AgentTask) {
  return {
    id: t.id,
    title: t.status,
    agentName: t.agentName,
    queuedBy: t.queuedBy ?? null,
    startedAt: t.startedAt,
    endedAt: t.endedAt ?? null,
    failedAt: t.failedAt ?? null,
    failureReason: t.failureReason ?? null,
    frameIds: t.frameIds ?? [],
  }
}

/** The event-specific part of a delivery body. */
export function payloadFor(event: CanvasEvent): Record<string, unknown> {
  switch (event.type) {
    case 'comment.created':
    case 'comment.replied':
      return {
        actor: { name: event.comment.from, kind: event.actorKind },
        comment: publicComment(event.comment),
        frame: event.frame ? publicFrame(event.frame) : null,
      }
    case 'comment.resolved':
      return {
        actor: { name: event.by },
        comment: publicComment(event.comment),
        frame: event.frame ? publicFrame(event.frame) : null,
      }
    case 'frame.created':
      return { actor: { name: event.actor.name, kind: event.actor.kind }, frame: publicFrame(event.frame) }
    case 'task.completed':
      return { actor: { name: event.task.agentName, kind: 'agent' }, task: publicTask(event.task) }
    case 'task.failed':
      return {
        actor: { name: event.task.agentName, kind: 'agent' },
        task: publicTask(event.task),
        reason: event.reason,
      }
    /* internal bookkeeping (server/assets/imageDescriptions.ts), not a hook event */
    case 'asset.stored':
      return {}
  }
}

function deliveryBody(canvas: Pick<Canvas, 'id' | 'name'>, event: CanvasEvent): Record<string, unknown> {
  return {
    id: `evt_${nanoid(12)}`,
    type: event.type,
    at: Date.now(),
    canvas: { id: canvas.id, name: canvas.name, url: canvasLink(canvas.id) },
    ...payloadFor(event),
  }
}

/* ------------------------------------------------------------------ */
/* Delivery                                                            */
/* ------------------------------------------------------------------ */

/** `sha256=<hex>` over `<timestamp>.<body>`: the timestamp in the signed
 *  string lets a receiver reject stale replays. */
function sign(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

/** `current` answers the hook as it is after the lookup, or nothing when it may no longer have this:
 *  then null, not sent and nothing to record. */
async function post(
  hook: WebhookRow,
  payload: Record<string, unknown>,
  current: () => Promise<WebhookRow | undefined> = async () => hook,
): Promise<WebhookDeliveryResult | null> {
  const problem = await targetProblem(hook.url)
  if (problem) return { ok: false, status: null, error: problem }
  let now: WebhookRow | undefined
  try {
    now = await current()
  } catch (error) {
    /* access could not be read just now: a failed attempt, retried like any other */
    return {
      ok: false,
      status: null,
      error: `could not check access: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!now) return null
  /* a new address is looked up first, like any other */
  if (now.url !== hook.url) return post(now, payload, current)
  const body = JSON.stringify(payload)
  const timestamp = Date.now()
  try {
    const res = await fetch(hook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        'x-doop-event': String(payload.type),
        'x-doop-delivery': String(payload.id),
        'x-doop-timestamp': String(timestamp),
        'x-doop-signature': sign(now.secret, timestamp, body),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    await res.body?.cancel().catch(() => {})
    if (res.ok) return { ok: true, status: res.status }
    const redirected = res.status >= 300 && res.status < 400
    return { ok: false, status: res.status, error: redirected ? 'redirects are not followed' : `HTTP ${res.status}` }
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'TimeoutError'
          ? `no response within ${TIMEOUT_MS / 1000}s`
          : err.message
        : String(err)
    return { ok: false, status: null, error: message }
  }
}

/** Keep on the row how an attempt went. Attempts to one hook can overlap (a slow failure, then a quick success): only
 *  the latest-started one may speak for the hook's health, so `lastAt` is when an attempt started. Of those started
 *  in the same millisecond, one that got through does. One that is not stored is reported, and the delivery goes on. */
async function record(id: string, startedAt: number, result: WebhookDeliveryResult): Promise<void> {
  const error = result.error ?? 'failed'
  const sameMoment = and(eq(table.lastAt, startedAt), result.ok ? undefined : gt(table.failures, 0))
  const pauses = sql`${table.enabled} and ${table.failures} + 1 >= ${DISABLE_AFTER_FAILURES}`
  const paused = `paused after ${DISABLE_AFTER_FAILURES} failed deliveries in a row (last: ${error})`
  await db
    .update(table)
    .set({
      lastStatus: result.status,
      lastAt: startedAt,
      ...(result.ok
        ? { lastError: null, failures: 0 }
        : {
            lastError: sql`case when ${pauses} then ${paused} else ${error} end`,
            failures: sql`${table.failures} + 1`,
            enabled: sql`${table.enabled} and not (${pauses})`,
          }),
    })
    .where(and(eq(table.id, id), or(isNull(table.lastAt), lt(table.lastAt, startedAt), sameMoment)))
    .catch((err: unknown) => reportError(err, { where: 'webhooks.write' }))
}

/** A hook as it is now; undefined when it was deleted or paused. */
async function enabledHook(id: string): Promise<WebhookRow | undefined> {
  const [hook] = await db
    .select()
    .from(table)
    .where(and(eq(table.id, id), table.enabled))
  return hook
}

/** The hook as it is now, if an event on this canvas is still its to receive: its
 *  owner can still open the canvas, and it is not deleted or paused. Asked right
 *  before every POST: either can change during a DNS lookup. */
async function stillDeliverable({ id, userId }: WebhookRow, canvasId: string): Promise<WebhookRow | undefined> {
  const canvas = store.canvasIfLoaded(canvasId) ?? (await store.open(canvasId))
  if (!canvas || !(await hasDurableCanvasAccess(userId, canvas))) return undefined
  return enabledHook(id)
}

async function send(
  hook: WebhookRow,
  canvasId: string,
  payload: Record<string, unknown>,
  attempt: number,
): Promise<void> {
  const startedAt = Date.now()
  const result = await post(hook, payload, () => stillDeliverable(hook, canvasId))
  if (!result) return
  await record(hook.id, startedAt, result)
  if (result.ok || attempt >= RETRY_DELAYS_MS.length) return
  const retry = async () => {
    /* with the URL and secret it has by then; if they can't be read, the attempt asks again and records that */
    const now = await enabledHook(hook.id).catch(() => hook)
    if (now) await send(now, canvasId, payload, attempt + 1)
  }
  setTimeout(() => void retry(), RETRY_DELAYS_MS[attempt]).unref()
}

/** The canvas event bus listener: fan an event out to every hook that
 *  subscribed to it and whose owner durably has access to the canvas. */
export function onCanvasEvent(canvasId: string, event: CanvasEvent): void {
  if (event.type === 'asset.stored') return
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return
  /* written now: the canvas and what the event is about go on changing */
  const body = deliveryBody(canvas, event)
  deliver(canvas, event.type, body).catch((error: unknown) => reportError(error, { where: 'webhooks.deliver' }))
}

async function deliver(canvas: Canvas, type: WebhookEventType, body: Record<string, unknown>): Promise<void> {
  const here = or(isNull(table.canvasId), eq(table.canvasId, canvas.id))
  const subscribed = await db
    .select()
    .from(table)
    .where(and(table.enabled, here, sql`${table.events} ? ${type}`))
  if (!subscribed.length) return
  /* their owners' access, in one read whatever their number */
  const holders = await durableHolders(
    subscribed.map((h) => h.userId),
    canvas,
  )
  for (const hook of subscribed) if (holders.includes(hook.userId)) void send(hook, canvas.id, body, 0)
}

/** A synchronous `ping`, so the settings page can show whether the other
 *  end answers before any real event happens. */
export async function testWebhook(
  userId: string,
  id: string,
  canvasId?: string,
): Promise<WebhookDeliveryResult | undefined> {
  const [hook] = await db
    .select()
    .from(table)
    .where(owned(userId, id, canvasId))
  if (!hook) return undefined
  const startedAt = Date.now()
  const result = await post(hook, {
    id: `evt_${nanoid(12)}`,
    type: 'ping',
    at: Date.now(),
    message: 'Hello from doop — this webhook is wired up.',
  })
  if (!result) return undefined
  await record(hook.id, startedAt, result)
  return result
}
