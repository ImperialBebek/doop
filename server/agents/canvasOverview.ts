import type { z } from 'zod'
import * as actions from '../canvas/actions.ts'
import type { TOOL_SHAPES } from './agentToolShapes.ts'
import { imagesForFrames } from '../assets/assets.ts'
import { catalog, deletedComponentsInUse, libraryCatalog } from '../canvas/components/componentActions.ts'
import { placementsOf } from '../canvas/components/componentPlacements.ts'
import { customAgentsForCanvas } from '../workspaces/customAgents.ts'
import { env } from '../env.ts'
import { existingStyle, existingStyleBrief } from './existingStyle.ts'
import { frameLength } from '../canvas/frames/storedText.ts'
import { fontsForCanvas } from '../assets/fonts.ts'
import { describeSyncFlow, getSyncFlow } from '../imports/ingest.ts'
import { store } from '../canvas/store.ts'
import { activeComponents } from '../../shared/components.ts'
import { describeTokens, NO_TOKENS_BRIEF, tokensBrief } from '../../shared/designTokens.ts'
import { describeLibrary, libraryBrief } from '../../shared/fonts.ts'
import type { FrameImage } from '../../shared/imageDescriptions.ts'
import type { Surface } from '../../shared/inlineData.ts'
import { canvasRulerGuides, frameRulerGuides } from '../../shared/guides.ts'
import { canvasPages, framePageId } from '../../shared/pages.ts'
import { DECISION_CAPTURE_OFF } from '../../shared/designDecisions.ts'
import type { Canvas, Frame, FrameApproval } from '../../shared/types.ts'
import {
  approvalCategory,
  frameStatusOf,
  isFrameStatusCategory,
  statusesForAgents,
  type FrameStatus,
} from '../../shared/frameStatuses.ts'
import { webFontFamilies, webFontsBrief } from '../../shared/webFonts.ts'

/**
 * What `get_canvas` tells an agent about a canvas, for MCP agents (server/agents/mcp.ts) and the Doop Agent
 * (server/agents/resident.ts) alike: its pages, its frames without their HTML, and what it already has to design with
 * (tokens, components, fonts and style guides). The notes name each surface's own tools.
 */

type CanvasOverviewInput = z.output<z.ZodObject<(typeof TOOL_SHAPES)['get_canvas']>>

export function isCompactCanvasView(view: unknown): view is 'pages' | 'layout' {
  return view === 'pages' || view === 'layout'
}

type CanvasOverview =
  | {
      ok: true
      data: Record<string, unknown>
      /** the frames listed, for MCP's in-conversation preview */
      shown: Frame[]
    }
  | { ok: false; error: string }

/** The tool each surface looks at a frame with. */
const SCREENSHOT_TOOL: Record<Surface, string> = { mcp: 'get_frame_screenshot', resident: 'screenshot_frame' }

/** Said once when any listed frame carries an image. */
const imagesNote = (surface: Surface) =>
  `Frames with \`images\` reference pictures people uploaded or pasted; each carries a \`description\` of what it shows (null while it is being written). Read them, and call ${SCREENSHOT_TOOL[surface]} on the relevant ones before designing. A frame that is nothing but one image is a reference pasted for you: leave it as it is and deliver in a separate frame. A design that uses images is an ordinary frame.`

/** get_canvas's `status` filter: a category matches every status in it, a name or id that one status; null when it
 *  names nothing on the canvas. */
function statusFilter(
  statuses: readonly FrameStatus[],
  query: string,
): ((approval: FrameApproval | null | undefined) => boolean) | null {
  const q = query.trim().toLowerCase()
  if (isFrameStatusCategory(q)) return (approval) => approvalCategory(approval) === q
  const one = statuses.find((s) => s.id === query.trim() || s.name.toLowerCase() === q)
  return one ? (approval) => frameStatusOf(approval, statuses).id === one.id : null
}

/** A frame as tool results list it: where it is and what state it is in, never its HTML. */
export function frameSummary(f: Frame, images?: FrameImage[]) {
  return {
    id: f.id,
    pageId: f.pageId,
    name: f.name,
    ...actions.frameStatusView(f),
    approval: f.approval ?? null,
    ...(f.demo ? { demo: true } : {}),
    ...(f.hidden ? { hidden: true } : {}),
    ...(f.locked ? { locked: true } : {}),
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    ...(f.rotation ? { rotation: f.rotation } : {}),
    updatedAt: new Date(f.updatedAt).toISOString(),
    updatedBy: f.updatedBy,
    ...(images?.length ? { images } : {}),
    htmlBytes: frameLength(f),
    /* public render of the CURRENT design — downloadable/hotlinkable
       (append &download, or .jpg?quality=90 for JPEG) */
    image_url: `${env.BETTER_AUTH_URL}/i/${f.id}.png?scale=2`,
  }
}

/** Said instead of the notes on designing with a canvas, when it is read for reference: its tokens, components and
 *  fonts are named on it alone, and a frame elsewhere that names them gets nothing. */
const REFERENCE_NOTE =
  'You are reading this canvas as a reference, not designing on it. Its tokens, components and fonts are its own and do not exist on the canvas you design on: never write its var(--name) tokens or <doop-use> components there. Match its look with that canvas’s own instead: take its values (`tokens`, `existingStyle`, screenshots of its frames) into tokens there, with create_tokens for what it lacks, and build its components there, or bring one in with import_component when it is published in a shared library.'

/** Only the full overview needs frame HTML. The pages and layout views use the frame index alone.
 *  `reference`: the agent reads it to follow, while designing on another canvas (a Doop Agent run reading past its
 *  own), so it is told how to match the canvas rather than how to design on it. */
export async function canvasOverview(
  c: Canvas,
  { view, query, page_id, status, approval_status }: CanvasOverviewInput,
  surface: Surface,
  { reference = false }: { reference?: boolean } = {},
): Promise<CanvasOverview> {
  const pages = canvasPages(c)
  if (page_id && !pages.some((page) => page.id === page_id))
    return {
      ok: false,
      error: `No page ${page_id} on this canvas. Its pages are listed by get_canvas without page_id.`,
    }
  const frameStatuses = actions.frameStatusesFor(c.id)
  const wanted = status === undefined ? undefined : statusFilter(frameStatuses, status)
  if (wanted === null)
    return {
      ok: false,
      error: `No frame status “${status}” on this canvas. Its statuses are ${frameStatuses.map((s) => `“${s.name}” (${s.category})`).join(', ')}.`,
    }
  /* demo frames (the Doop welcome show, seeded examples) are product
     content, not user work — hidden so agents never mistake them for
     the canvas's established style */
  const needle = query?.trim().toLowerCase()
  const shown = c.frames.filter(
    (f) =>
      !f.demo &&
      (!needle || f.name.toLowerCase().includes(needle)) &&
      (!page_id || framePageId(c, f) === page_id) &&
      (!wanted || wanted(f.approval)) &&
      (!approval_status || actions.frameStatusView(f).approvalStatus === approval_status),
  )
  const guides = c.guides ?? []
  const topGuides = canvasRulerGuides(page_id ? guides.filter((g) => g.pageId === page_id) : guides)
  const ownGuides = guides.filter((g) => g.frameId !== undefined)
  const frameGuidesOf = (f: Frame) =>
    ownGuides.length
      ? frameRulerGuides(ownGuides, {
          id: f.id,
          x: f.x,
          y: f.y,
          width: f.width,
          height: f.height,
          rotation: f.rotation,
          pageId: framePageId(c, f),
        })
      : []
  if (isCompactCanvasView(view)) {
    const selected = page_id ? pages.filter((page) => page.id === page_id) : pages
    if (view === 'pages') {
      const counts = new Map<string, number>()
      for (const frame of shown) {
        const id = framePageId(c, frame)
        counts.set(id, (counts.get(id) ?? 0) + 1)
      }
      const summaries = selected.map(({ id, name, sections }) => ({
        id,
        name,
        frameCount: counts.get(id) ?? 0,
        ...(sections?.length && { sectionCount: sections.length }),
      }))
      return { ok: true, shown, data: { pages: summaries } }
    }
    const frames = shown.map((f) => {
      const rulerGuides = frameGuidesOf(f)
      return {
        id: f.id,
        name: f.name,
        pageId: framePageId(c, f),
        x: f.x,
        y: f.y,
        width: f.width,
        height: f.height,
        ...(f.rotation ? { rotation: f.rotation } : {}),
        ...(rulerGuides.length ? { rulerGuides } : {}),
      }
    })
    return {
      ok: true,
      shown,
      data: { pages: selected, frames, ...(topGuides.length ? { rulerGuides: topGuides } : {}) },
    }
  }
  const docs = store.getGuidelines(c.id)
  const library = fontsForCanvas(c)
  const customAgents = await customAgentsForCanvas(c)
  const sharedLibraries = libraryCatalog(c)
  /* one pass over the canvas's frames answers for the catalog and for what was deleted */
  const placements = placementsOf(c)
  const deletedInUse = deletedComponentsInUse(c, placements)
  const tokens = store.getTokens(c.id)
  const tokenThemes = store.getTokenThemes(c.id)
  /* a canvas that already has a look: what its frames share, so new work reuses it */
  const established = existingStyle(c)
  /* design-synced canvases carry a flow map: real user navigation between
     the synced screens — context a redesign must respect */
  const flow = describeSyncFlow(await getSyncFlow(c), c.frames)
  const images = await imagesForFrames(shown.map((f) => f.id))
  const notes = reference
    ? [...(images.size ? [imagesNote(surface)] : []), REFERENCE_NOTE]
    : [
        ...(images.size ? [imagesNote(surface)] : []),
        ...(flow.length
          ? [
              'This canvas is synced from a live app and `flow` shows how its screens connect — including how often real users take each path. Do not bury or weaken elements that carry heavy navigation.',
            ]
          : []),
        ...(c.decisionCaptureEnabled === false ? [DECISION_CAPTURE_OFF] : []),
        ...(docs.length
          ? [
              'This canvas has style guides. Call get_guidelines for each relevant one BEFORE designing — every frame must follow them.',
            ]
          : []),
        ...(library.length ? [libraryBrief(library)] : []),
        webFontsBrief(),
        ...(tokens.length ? [tokensBrief(tokens, tokenThemes)] : established ? [] : [NO_TOKENS_BRIEF]),
        ...(established ? [existingStyleBrief(established, { tokens: tokens.length > 0 })] : []),
        ...(activeComponents(c.components).length
          ? [
              'This canvas has components. Anything they cover goes in through <doop-use> as shown in each entry’s usage, never redrawn by hand.',
            ]
          : []),
        ...(deletedInUse.length
          ? [
              'deletedComponents lists components that were deleted while instances of them remain: those instances keep their look, follow nothing and read back as full markup. Leave them as they are unless asked; restore_component brings one back.',
            ]
          : []),
      ]
  return {
    ok: true,
    shown,
    data: {
      id: c.id,
      name: c.name,
      pages,
      frameStatuses: statusesForAgents(frameStatuses),
      ...(c.thumbnailFrameId ? { thumbnailFrameId: c.thumbnailFrameId } : {}),
      frames: shown.map((f) => {
        const rulerGuides = frameGuidesOf(f)
        return {
          ...frameSummary(f, images.get(f.id)),
          ...(rulerGuides.length ? { rulerGuides } : {}),
        }
      }),
      ...(topGuides.length ? { rulerGuides: topGuides } : {}),
      guidelines: docs.map((d) => ({
        name: d.name,
        title: actions.guidelineTitle(d),
        summary: actions.guidelineSummary(d),
        bytes: d.markdown.length,
      })),
      ...(activeComponents(c.components).length
        ? { components: catalog(c, activeComponents(c.components), placements) }
        : {}),
      ...(deletedInUse.length ? { deletedComponents: deletedInUse } : {}),
      ...(sharedLibraries.length ? { workspaceLibraries: sharedLibraries } : {}),
      ...(library.length ? { fonts: describeLibrary(library) } : {}),
      ...(customAgents.length
        ? {
            customAgents: customAgents.map((a) => ({
              name: a.name,
              mention: `@${a.id}`,
              blurb: a.blurb,
              ...(a.reviewer ? { reviewer: true } : {}),
            })),
          }
        : {}),
      webFonts: webFontFamilies(),
      ...(tokens.length ? { tokens: describeTokens(tokens) } : {}),
      ...(tokenThemes.length ? { tokenThemes } : {}),
      ...(established ? { existingStyle: established } : {}),
      ...(flow.length ? { flow } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
  }
}
