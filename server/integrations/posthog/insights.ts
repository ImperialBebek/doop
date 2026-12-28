import { z } from 'zod'
import { hogql, PostHogError } from './client.ts'
import type { PostHogConnection } from './connection.ts'

/**
 * What PostHog knows about how people use a page, shaped for a designer (an
 * agent or a person) rather than an analyst: where visitors arrive and leave,
 * how far they read, what they click, what frustrates them, and the
 * recordings worth watching. Every outside value is bound through HogQL's
 * `values`, never spliced into the query text.
 */

const lookBack = z.number().int().min(1).max(90).default(30).describe('Look-back window in days, 1-90, default 30')

export const insightsInput = z.object({
  url: z.string().trim().min(1).max(2000).describe('The live page, e.g. https://example.com/pricing'),
  days: lookBack,
})

export const pagesInput = z.object({
  days: lookBack,
  limit: z.number().int().min(1).max(50).default(20).describe('Pages to return, 1-50, default 20'),
})

export const heatmapInput = z.object({
  url: z.string().trim().min(1).max(2000),
  width: z.number().int().min(200).max(4000),
  days: z.number().int().min(1).max(90).default(30),
  type: z.enum(['click', 'rageclick']).default('click'),
})

/** The page's address without query or fragment, in both trailing-slash
 *  spellings PostHog may have recorded it under. */
export function pageAddress(raw: string) {
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    throw new PostHogError('That is not a page address. Pass the full URL, e.g. https://example.com/pricing.', 400)
  }
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const bare = `${url.origin}${path === '/' ? '' : path}`
  return {
    url: path === '/' ? `${url.origin}/` : bare,
    host: url.host,
    u1: bare,
    u2: `${bare}/`,
    p1: path,
    p2: path === '/' ? '/' : `${path}/`,
  }
}

const num = (value: unknown) => (value === null || value === undefined ? 0 : Number(value) || 0)
const str = (value: unknown) => (typeof value === 'string' ? value : value == null ? '' : String(value))
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0)

const SINCE = 'timestamp > now() - toIntervalDay({days})'
const ON_PAGE = 'cutQueryStringAndFragment(properties.$current_url) IN ({u1}, {u2})'

function replayUrl(connection: PostHogConnection, sessionId: string) {
  return `${connection.apiBase}/project/${connection.projectId}/replay/${encodeURIComponent(sessionId)}`
}

/** The most viewed pages, so an agent knows which addresses have data. */
export async function topPages(connection: PostHogConnection, input: z.input<typeof pagesInput>) {
  const { days, limit } = pagesInput.parse(input)
  const rows = await hogql(
    connection,
    connection.projectId,
    `SELECT cutQueryStringAndFragment(properties.$current_url) AS url, count() AS views, count(DISTINCT person_id) AS visitors
     FROM events WHERE event = '$pageview' AND ${SINCE}
     GROUP BY url ORDER BY views DESC LIMIT {limit}`,
    { days, limit },
  )
  return {
    project: connection.projectName,
    days,
    pages: rows.map(([url, views, visitors]) => ({ url: str(url), views: num(views), visitors: num(visitors) })),
  }
}

type ClickRow = { label: string; href: string | null; clicks: number; people: number }

/** A visitor's link can carry credentials or a one-time token. Keep only the destination. */
function clickHref(value: unknown, page: string): string | null {
  if (typeof value !== 'string') return null
  const path = value.trim().split(/[?#]/, 1)[0]
  if (!path || /[\\\p{Cc}]/u.test(path)) return null
  const protocolRelative = path.startsWith('//')
  if (!protocolRelative && !/^[^/]*:/.test(path)) return path
  const url = URL.parse(path, protocolRelative ? page : undefined)
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  return url.origin + url.pathname
}

/** Everything about one page in one answer. The queries run side by side. */
export async function pageInsights(connection: PostHogConnection, input: z.input<typeof insightsInput>) {
  const { url: raw, days } = insightsInput.parse(input)
  const page = pageAddress(raw)
  const values = { days, u1: page.u1, u2: page.u2, p1: page.p1, p2: page.p2, host: page.host }
  const run = (query: string) => hogql(connection, connection.projectId, query, values)
  const [traffic, sessions, scroll, clicks, frustration, next, replays] = await Promise.all([
    run(
      `SELECT count() AS views, count(DISTINCT person_id) AS visitors, count(DISTINCT $session_id) AS sessions
       FROM events WHERE event = '$pageview' AND ${SINCE} AND ${ON_PAGE}`,
    ),
    run(
      `SELECT
         countIf(cutQueryStringAndFragment($entry_current_url) IN ({u1}, {u2})) AS entries,
         avgIf($is_bounce, cutQueryStringAndFragment($entry_current_url) IN ({u1}, {u2})) AS bounce,
         medianIf($session_duration, cutQueryStringAndFragment($entry_current_url) IN ({u1}, {u2})) AS duration,
         countIf(cutQueryStringAndFragment($exit_current_url) IN ({u1}, {u2})) AS exits
       FROM sessions
       WHERE $start_timestamp > now() - toIntervalDay({days})
         AND (cutQueryStringAndFragment($entry_current_url) IN ({u1}, {u2})
           OR cutQueryStringAndFragment($exit_current_url) IN ({u1}, {u2}))`,
    ),
    run(
      `SELECT count() AS leaves,
         median(toFloat(properties.$prev_pageview_max_content_percentage)) AS median_reach,
         countIf(toFloat(properties.$prev_pageview_max_content_percentage) >= 0.25) AS q1,
         countIf(toFloat(properties.$prev_pageview_max_content_percentage) >= 0.5) AS q2,
         countIf(toFloat(properties.$prev_pageview_max_content_percentage) >= 0.75) AS q3,
         countIf(toFloat(properties.$prev_pageview_max_content_percentage) >= 0.95) AS q4
       FROM events
       WHERE event = '$pageleave' AND ${SINCE} AND ${ON_PAGE}
         AND properties.$prev_pageview_max_content_percentage IS NOT NULL`,
    ),
    run(
      `SELECT event,
         substring(coalesce(nullIf(trim(properties.$el_text), ''), arrayStringConcat(elements_chain_texts, ' ')), 1, 80) AS label,
         any(nullIf(elements_chain_href, '')) AS href,
         count() AS clicks,
         count(DISTINCT person_id) AS people
       FROM events
       WHERE event IN ('$autocapture', '$rageclick', '$dead_click') AND ${SINCE} AND ${ON_PAGE}
         AND (event != '$autocapture' OR properties.$event_type = 'click')
       GROUP BY event, label
       ORDER BY clicks DESC
       LIMIT 15 BY event`,
    ),
    /* the whole count, not the sum of the 15 most frequent labels above */
    run(
      `SELECT countIf(event = '$rageclick') AS rage, countIf(event = '$dead_click') AS dead
       FROM events
       WHERE event IN ('$dead_click', '$rageclick') AND ${SINCE} AND ${ON_PAGE}`,
    ),
    run(
      `SELECT properties.$pathname AS path, count() AS views
       FROM events
       WHERE event = '$pageview' AND ${SINCE} AND properties.$host = {host}
         AND properties.$prev_pageview_pathname IN ({p1}, {p2})
       GROUP BY path ORDER BY views DESC LIMIT 8`,
    ),
    run(
      `SELECT session_id,
         min(start_time) AS started,
         sum(active_milliseconds) AS active_ms,
         sum(click_count) AS clicks,
         sum(console_error_count) AS errors,
         session_id IN (SELECT $session_id FROM events WHERE event = '$rageclick' AND ${SINCE} AND ${ON_PAGE}) AS raged
       FROM session_replay_events
       WHERE start_time > now() - toIntervalDay({days})
         AND session_id IN (SELECT $session_id FROM events WHERE event = '$pageview' AND ${SINCE} AND ${ON_PAGE})
       GROUP BY session_id
       HAVING active_ms > 5000
       ORDER BY raged DESC, errors DESC, active_ms DESC
       LIMIT 8`,
    ),
  ])

  const [views, visitors, sessionCount] = (traffic[0] ?? []).map(num)
  const [entries, bounce, duration, exits] = (sessions[0] ?? []).map(num)
  const [leaves, medianReach, q1, q2, q3, q4] = (scroll[0] ?? []).map(num)
  const [rageTotal, deadTotal] = (frustration[0] ?? []).map(num)
  const byEvent = (event: string): ClickRow[] =>
    clicks
      .filter((row) => row[0] === event)
      .map(([, label, href, count, people]) => ({
        label: str(label) || '(no text)',
        href: clickHref(href, page.url),
        clicks: num(count),
        people: num(people),
      }))

  return {
    page: page.url,
    project: connection.projectName,
    days,
    traffic: { pageviews: views ?? 0, visitors: visitors ?? 0, sessions: sessionCount ?? 0 },
    as_landing_page: {
      entries: entries ?? 0,
      bounce_rate_pct: pct(bounce ?? 0, 1),
      median_session_seconds: Math.round(duration ?? 0),
    },
    exit_rate_pct: pct(exits ?? 0, sessionCount ?? 0),
    scroll_depth: {
      measured_visits: leaves ?? 0,
      median_reach_pct: Math.round((medianReach ?? 0) * 100),
      reached_pct: {
        '25': pct(q1 ?? 0, leaves ?? 0),
        '50': pct(q2 ?? 0, leaves ?? 0),
        '75': pct(q3 ?? 0, leaves ?? 0),
        '95': pct(q4 ?? 0, leaves ?? 0),
      },
    },
    top_clicks: byEvent('$autocapture'),
    /* every rage and dead click on the page; the lists below hold the 15 most frequent labels */
    totals: { rage_clicks: rageTotal ?? 0, dead_clicks: deadTotal ?? 0 },
    rage_clicks: byEvent('$rageclick'),
    dead_clicks: byEvent('$dead_click'),
    next_pages: next.map(([path, count]) => ({ path: str(path), views: num(count) })),
    recordings: replays.map(([sessionId, started, activeMs, clickCount, errors, raged]) => ({
      url: replayUrl(connection, str(sessionId)),
      started: str(started),
      active_seconds: Math.round(num(activeMs) / 1000),
      clicks: num(clickCount),
      console_errors: num(errors),
      rage_clicked: !!num(raged),
    })),
  }
}

/** Click (or rage-click) density for one page at about one width, in the
 *  page's own pixels at `width`: what the canvas paints over an imported
 *  frame. `reach` counts visits by the furthest pixel they saw. */
export async function pageHeatmap(connection: PostHogConnection, input: z.input<typeof heatmapInput>) {
  const { url, width, days, type } = heatmapInput.parse(input)
  const page = pageAddress(url)
  /* visitors on a similar screen: PostHog's own overlay buckets widths too */
  const values = {
    days,
    type,
    width,
    u1: page.u1,
    u2: page.u2,
    minW: Math.round(width * 0.85),
    maxW: Math.round(width * 1.15),
  }
  const [points, reach] = await Promise.all([
    hogql(
      connection,
      connection.projectId,
      `SELECT round(x * {width} / viewport_width) AS px, y * scale_factor AS py, count() AS n
       FROM heatmaps
       WHERE type = {type} AND ${SINCE}
         AND cutQueryStringAndFragment(current_url) IN ({u1}, {u2})
         AND NOT pointer_target_fixed AND viewport_width > 0
         AND viewport_width * scale_factor BETWEEN {minW} AND {maxW}
       GROUP BY px, py ORDER BY n DESC LIMIT 5000`,
      values,
    ),
    hogql(
      connection,
      connection.projectId,
      `SELECT floor(toFloat(properties.$prev_pageview_max_content) / 100) * 100 AS reached, count() AS n
       FROM events
       WHERE event = '$pageleave' AND ${SINCE} AND ${ON_PAGE}
         AND toFloat(properties.$viewport_width) BETWEEN {minW} AND {maxW}
         AND properties.$prev_pageview_max_content IS NOT NULL
       GROUP BY reached ORDER BY reached`,
      values,
    ),
  ])
  return {
    page: page.url,
    width,
    days,
    type,
    points: points.map(([x, y, n]) => ({ x: num(x), y: num(y), n: num(n) })),
    reach: reach.map(([y, n]) => ({ y: num(y), n: num(n) })),
  }
}
