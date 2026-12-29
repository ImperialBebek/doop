import { store } from '../../canvas/store.ts'
import { pageIn } from '../../canvas/frames/importMarker.ts'
import { frameImportedFrom } from '../../canvas/frames/storedText.ts'
import { env } from '../../env.ts'
import { AutomationPullError } from '../automationPullError.ts'
import type { AutomationPullResult, AutomationWatchReading } from '../../extensions.ts'
import type { Actor } from '../../../shared/types.ts'
import {
  POSTHOG_METRIC_LABEL,
  formatPostHogReading,
  type PostHogMetric,
  type PostHogPullStep,
  type PostHogWatchTrigger,
} from '../../../shared/posthogAutomation.ts'
import type { Frame } from '../../../shared/types.ts'
import { PostHogError } from './client.ts'
import { getConnection, type PostHogConnection } from './connection.ts'
import { pageAddress, pageInsights } from './insights.ts'

/**
 * PostHog in automations. The pull step reads one page's insights with the
 * workflow owner's connection and hands them to every later agent step as a
 * brief, importing the page onto the step's canvas once so the heatmap and
 * the redesign have a source frame. The watch trigger takes the same
 * reading on a clock and fires when one number is above its line.
 */

type PageInsights = Awaited<ReturnType<typeof pageInsights>>

const PULL_DAYS = 30

/** The one number a watch compares; undefined when PostHog measured nothing
 *  it could be read from (a share of no visits is not 100%). */
export function watchReading(metric: PostHogMetric, insights: PageInsights): number | undefined {
  switch (metric) {
    case 'bounce':
      return insights.as_landing_page.entries ? insights.as_landing_page.bounce_rate_pct : undefined
    case 'exit':
      return insights.traffic.sessions ? insights.exit_rate_pct : undefined
    case 'unread':
      return insights.scroll_depth.measured_visits
        ? Math.round((100 - insights.scroll_depth.reached_pct['50']) * 10) / 10
        : undefined
    case 'rage':
      return insights.totals.rage_clicks
    case 'dead':
      return insights.totals.dead_clicks
  }
}

const thousands = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n))

/** The run summary's words for a reading: "1.2k visits · bounce 61% · 12 rage clicks". */
export function insightsSummary(insights: PageInsights): string {
  const parts = [
    `${thousands(insights.traffic.pageviews)} ${insights.traffic.pageviews === 1 ? 'visit' : 'visits'}`,
    insights.as_landing_page.entries ? `bounce ${insights.as_landing_page.bounce_rate_pct}%` : '',
    insights.scroll_depth.measured_visits ? `${insights.scroll_depth.reached_pct['50']}% read past half` : '',
  ]
  const rage = insights.totals.rage_clicks
  if (rage) parts.push(`${rage} rage ${rage === 1 ? 'click' : 'clicks'}`)
  return parts.filter(Boolean).join(' · ')
}

function clickLines(title: string, rows: PageInsights['top_clicks']): string[] {
  if (!rows.length) return []
  return [
    `${title}:`,
    ...rows.slice(0, 8).map((row) => `- "${row.label}"${row.href ? ` (${row.href})` : ''}: ${row.clicks}`),
  ]
}

/** The reading as an agent brief: every number a redesign can answer. */
export function insightsBrief(insights: PageInsights, frameLink?: string): string {
  const depth = insights.scroll_depth
  return [
    `PostHog reading for ${insights.page} (last ${insights.days} days, project ${insights.project}):`,
    frameLink ? `Imported source frame: ${frameLink}` : '',
    `Traffic: ${insights.traffic.pageviews} pageviews, ${insights.traffic.visitors} visitors, ${insights.traffic.sessions} sessions.`,
    insights.as_landing_page.entries
      ? `As a landing page: ${insights.as_landing_page.entries} entries, bounce rate ${insights.as_landing_page.bounce_rate_pct}%, median session ${insights.as_landing_page.median_session_seconds}s.`
      : '',
    `Exit rate: ${insights.exit_rate_pct}%.`,
    depth.measured_visits
      ? `Scroll depth (${depth.measured_visits} visits): median ${depth.median_reach_pct}% of the page; ${depth.reached_pct['25']}% reach a quarter, ${depth.reached_pct['50']}% half, ${depth.reached_pct['75']}% three quarters, ${depth.reached_pct['95']}% the end.`
      : '',
    ...clickLines('Most clicked', insights.top_clicks),
    insights.totals.rage_clicks || insights.totals.dead_clicks
      ? `Frustration: ${insights.totals.rage_clicks} rage clicks, ${insights.totals.dead_clicks} dead clicks in all.`
      : '',
    ...clickLines('Rage clicks (frustration)', insights.rage_clicks),
    ...clickLines('Dead clicks (nothing happened)', insights.dead_clicks),
    insights.next_pages.length
      ? `Next pages: ${insights.next_pages.map((row) => `${row.path} (${row.views})`).join(', ')}.`
      : '',
    insights.recordings.length
      ? `Recordings worth watching: ${insights.recordings
          .slice(0, 3)
          .map((row) => `${row.url}${row.rage_clicked ? ' (rage-clicked)' : ''}`)
          .join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}

async function connectionFor(ownerId: string): Promise<PostHogConnection> {
  const connection = await getConnection(ownerId)
  if (!connection) throw new AutomationPullError('PostHog is not connected', 'reconnect')
  return connection
}

async function read(ownerId: string, url: string, days: number): Promise<PageInsights> {
  const connection = await connectionFor(ownerId)
  try {
    return await pageInsights(connection, { url, days })
  } catch (error) {
    if (error instanceof PostHogError) {
      // A rejected key or a missing project requires a new connection.
      if (error.status === 409 || error.status === 404) throw new AutomationPullError(error.message, 'reconnect')
      throw new AutomationPullError(error.message)
    }
    throw error
  }
}

/** The frame imported from the page, by the address PostHog records it
 *  under: a capture of `/pricing?utm=x` is the pricing page. */
function importedFrameFor(frames: Frame[], page: string): Frame | undefined {
  return frames.find((frame) => {
    const source = pageIn(frameImportedFrom(frame))
    if (!source) return false
    try {
      return pageAddress(source).url === page
    } catch {
      return false
    }
  })
}

const frameLink = (canvasId: string, frameId: string) =>
  `${env.BETTER_AUTH_URL}/c/${encodeURIComponent(canvasId)}?frame=${encodeURIComponent(frameId)}`

/** The page on the step's canvas: the frame already imported from it, else
 *  a fresh import. A page that cannot be captured leaves the reading intact;
 *  the summary says so. The importer is loaded when first needed: the resident
 *  agent imports this extension before the extension registry, and the
 *  importer's own imports lead back to that registry. */
async function sourceFrame(
  canvasId: string,
  page: string,
  actor: Actor,
): Promise<{ link?: string; imported: boolean; failed?: string }> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) throw new AutomationPullError('canvas not found')
  const existing = importedFrameFor(canvas.frames, page)
  if (existing) return { link: frameLink(canvasId, existing.id), imported: false }
  const { isImportWriteFailure } = await import('../../canvas/canvasWrites.ts')
  try {
    const { createImportedWebpageFrame } = await import('../../imports/webpageImport.ts')
    const { frame } = await createImportedWebpageFrame({ canvasId, url: page, actor })
    if (!frame) throw new AutomationPullError('canvas not found')
    return { link: frameLink(canvasId, frame.id), imported: true }
  } catch (error) {
    /* a refused write fails the pull; only a page that could not be captured is a note */
    if (error instanceof AutomationPullError || isImportWriteFailure(error)) throw error
    return { imported: false, failed: error instanceof Error ? error.message : String(error) }
  }
}

export async function runPostHogPull(
  step: PostHogPullStep,
  ctx: { ownerId: string; actor: Actor },
): Promise<AutomationPullResult> {
  const insights = await read(ctx.ownerId, step.url, PULL_DAYS)
  // The importer embeds its URL in the shared frame. Use the reading's address without query or fragment.
  const source = await sourceFrame(step.canvasId, insights.page, ctx.actor)
  const summary = [
    insightsSummary(insights),
    source.imported ? 'page imported' : '',
    source.failed ? 'page could not be imported' : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return { summary, brief: insightsBrief(insights, source.link), url: source.link }
}

export async function evaluatePostHogWatch(
  trigger: PostHogWatchTrigger,
  ctx: { ownerId: string },
): Promise<AutomationWatchReading> {
  const insights = await read(ctx.ownerId, trigger.url, trigger.days)
  const value = watchReading(trigger.metric, insights)
  const label = POSTHOG_METRIC_LABEL[trigger.metric]
  const line = formatPostHogReading(trigger.metric, trigger.threshold)
  const window = `over ${trigger.days} ${trigger.days === 1 ? 'day' : 'days'}`
  if (value === undefined)
    return {
      fired: false,
      summary: `PostHog: ${label} on ${insights.page} has no measured visits ${window} (the line is ${line})`,
      brief: `Started by hand: PostHog measured no visits the ${label} could be read from.\n${insightsBrief(insights)}`,
    }
  const fired = value > trigger.threshold
  const reading = formatPostHogReading(trigger.metric, value)
  return {
    fired,
    summary: `PostHog: ${label} on ${insights.page} is ${reading} ${window} (${fired ? 'above' : 'not above'} ${line})`,
    brief: `${fired ? `Why this run started: ${label} on the page is ${reading}, above the ${line} line.` : `Started by hand: ${label} on the page is ${reading} (the line is ${line}).`}\n${insightsBrief(insights)}`,
  }
}
