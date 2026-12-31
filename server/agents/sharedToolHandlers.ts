import type { z } from 'zod'
import * as actions from '../canvas/actions.ts'
import type { SharedToolName, TOOL_SHAPES } from './agentToolShapes.ts'
import { canvasOverview } from './canvasOverview.ts'
import { runCanvasWrite } from '../canvas/canvasWrites.ts'
import * as persist from '../db/persist.ts'
import { captureFeature, captureTokenResults } from '../ops/featureEvents.ts'
import { addPage, pageList, savePages } from '../canvas/pageTools.ts'
import { PrototypeScanError } from '../canvas/prototypeIndex.ts'
import { prototypeReport, prototypeUrl, setPrototypeStart } from './prototypeTools.ts'
import { sectionToolHandlers } from './sectionTools.ts'
import { tokenImpact } from '../canvas/components/tokenImpact.ts'
import { store } from '../canvas/store.ts'
import { agentKeyOf } from '../../shared/agentIdentity.ts'
import type { CanvasRole } from '../../shared/canvasRole.ts'
import {
  describeTokens,
  tokensCss,
  tokensMarkdown,
  tokensNamed,
  tokensTailwind,
  type TokenResult,
} from '../../shared/designTokens.ts'
import type { Surface } from '../../shared/inlineData.ts'
import { samePages } from '../../shared/pages.ts'
import { DECISION_CAPTURE_OFF } from '../../shared/designDecisions.ts'
import type { Actor, Canvas } from '../../shared/types.ts'

/**
 * One handler for each simple tool that MCP agents (server/agents/mcp.ts) and the Doop Agent (server/agents/resident.ts) both
 * call: it does the work and says what to answer, so the two get the same answer. Each surface keeps only what it
 * does around any call: MCP checks the account may use the canvas and adds the feedback waiting for the agent; the
 * Doop Agent counts what its run delivered. The input is already checked against the tool's shape
 * (agentToolShapes.ts) on both. Tools that stream, render or keep run state of their own keep a handler per surface.
 */

interface SharedToolContext {
  canvas: Canvas
  actor: Actor
  /** the account the agent works for, whose feature events these are */
  userId: string | undefined
  surface: Surface
  /** the canvas is read for reference while the agent designs on another (a Doop Agent run reading past its own) */
  reference?: boolean
}

type SharedToolOutcome =
  | {
      ok: true
      /** JSON, or text a tool answers in a format of its own (get_tokens as CSS) */
      data: string | Record<string, unknown>
      /** What a run that made the call delivered (server/agents/resident.ts `deliveredWork`): the call changed how the canvas
       *  is organised (its name, its pages), or wrote this many tokens. */
      arranged?: boolean
      tokenWrites?: number
    }
  | { ok: false; error: string }

type SharedToolInput<Name extends SharedToolName> = z.output<z.ZodObject<(typeof TOOL_SHAPES)[Name]>>

export interface SharedToolHandler<Name extends SharedToolName> {
  /** what the account needs on the canvas: a read needs only to view it */
  access: CanvasRole
  run(input: SharedToolInput<Name>, context: SharedToolContext): SharedToolOutcome | Promise<SharedToolOutcome>
}

/** The token writes that took: a run that made one delivered work. */
export function tokenWritesIn(results: readonly TokenResult[]): number {
  return results.filter((r) => r.result !== 'error').length
}

/** A frame id given to clear: null, or the empty string the Doop Agent cleared with before it took null. */
const frameIdOrNull = (given: string | null): string | null => given?.trim() || null

export function listedGuidelines(canvasId: string) {
  const guidelines = store.getGuidelines(canvasId).map((doc) => ({
    name: doc.name,
    title: actions.guidelineTitle(doc),
    summary: actions.guidelineSummary(doc),
    bytes: doc.markdown.length,
    updatedAt: new Date(doc.updatedAt).toISOString(),
    updatedBy: doc.updatedBy,
  }))
  return guidelines.length
    ? { guidelines }
    : {
        guidelines,
        note: 'No style guides on this canvas yet. Set one with set_guidelines when a human hands you brand or style rules.',
      }
}

export function readGuideline(
  canvasId: string,
  name: string,
): { ok: true; data: string } | { ok: false; error: string } {
  const docs = store.getGuidelines(canvasId)
  const doc = docs.find((entry) => entry.name === name.trim().toLowerCase())
  if (doc) return { ok: true, data: doc.markdown }
  return {
    ok: false,
    error: docs.length
      ? `no style guide named “${name}” — this canvas has: ${docs.map((entry) => entry.name).join(', ')}`
      : 'no style guides on this canvas yet',
  }
}

const HANDLERS: { [Name in SharedToolName]?: SharedToolHandler<Name> } = {
  update_canvas: {
    access: 'edit',
    run({ name }, { canvas, actor }) {
      const before = canvas.name
      const renamed = actions.renameCanvas(canvas.id, name, actor)
      if (!renamed) return { ok: false, error: `canvas ${canvas.id} not found` }
      return { ok: true, data: { ok: true, id: renamed.id, name: renamed.name }, arranged: renamed.name !== before }
    },
  },
  create_canvas_page: {
    access: 'edit',
    run({ name }, { canvas, actor }) {
      const created = addPage(canvas.id, name, actor)
      if (!created.ok) return created
      return { ok: true, data: { ok: true, ...created.value }, arranged: true }
    },
  },
  set_canvas_pages: {
    access: 'edit',
    run({ expectedPages, pages }, { canvas, actor }) {
      const before = pageList(canvas)
      const saved = savePages(canvas, expectedPages, pages, actor)
      if (!saved.ok) return saved
      return { ok: true, data: { ok: true, pages: saved.value }, arranged: !samePages(before, saved.value) }
    },
  },
  ...sectionToolHandlers,
  get_prototype: {
    access: 'view',
    async run(_input, { canvas }) {
      try {
        return { ok: true, data: await prototypeReport(canvas) }
      } catch (error) {
        if (error instanceof PrototypeScanError) return { ok: false, error: error.message }
        throw error
      }
    },
  },
  set_prototype_start: {
    access: 'edit',
    run({ pageId, frame_id }, { canvas, actor, userId, surface }) {
      const frameId = frameIdOrNull(frame_id)
      const result = setPrototypeStart(canvas, pageId || undefined, frameId, actor)
      if (!result.ok) return result
      captureFeature(userId, 'prototype_start_set', surface, { canvas_id: canvas.id, cleared: frameId === null })
      return {
        ok: true,
        data: { ok: true, pages: result.pages, prototype_url: prototypeUrl(canvas.id, result.pageId) },
      }
    },
  },
  set_canvas_thumbnail: {
    access: 'edit',
    run({ frame_id }, { canvas, actor }) {
      const saved = actions.setCanvasThumbnail(canvas.id, frameIdOrNull(frame_id), actor)
      if (!saved) return { ok: false, error: `no frame ${frame_id} on canvas ${canvas.id}` }
      return { ok: true, data: { ok: true, thumbnailFrameId: saved.thumbnailFrameId ?? null } }
    },
  },
  set_status: {
    access: 'edit',
    async run({ status }, { canvas, actor }) {
      await actions.setAgentStatus(canvas.id, actor, status)
      return { ok: true, data: { ok: true, status: status.trim() || null } }
    },
  },
  list_guidelines: {
    access: 'view',
    run(_input, { canvas }) {
      return { ok: true, data: listedGuidelines(canvas.id) }
    },
  },
  get_guidelines: {
    access: 'view',
    run({ name }, { canvas }) {
      return readGuideline(canvas.id, name)
    },
  },
  set_guidelines: {
    access: 'edit',
    run({ name, markdown, title }, { canvas, actor }) {
      try {
        const doc = actions.setGuideline(canvas.id, name, markdown, actor, undefined, title)
        if (doc === undefined) return { ok: false, error: `canvas ${canvas.id} not found` }
        /* it wrote them, so it has read them: only MCP's nudge to read the guidelines first looks (server/agents/mcp/responses.ts) */
        actions.markGuidelinesSeen(canvas.id, agentKeyOf(actor))
        return {
          ok: true,
          data: doc
            ? { ok: true, name: doc.name, title: actions.guidelineTitle(doc), bytes: doc.markdown.length }
            : { ok: true, deleted: true },
        }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'invalid guideline doc' }
      }
    },
  },
  get_canvas: {
    access: 'view',
    async run(input, { canvas, surface, reference }) {
      const overview = await canvasOverview(canvas, input, surface, { reference })
      return overview.ok ? { ok: true, data: overview.data } : overview
    },
  },
  get_tokens: {
    access: 'view',
    run({ types, name_pattern, format, impact_of, impact_after }, { canvas }) {
      if (impact_of !== undefined) {
        if (types || name_pattern !== undefined || (format && format !== 'json'))
          return { ok: false, error: 'Use impact_of alone with JSON output.' }
        return tokenImpact(canvas.id, impact_of, impact_after)
      }
      if (impact_after !== undefined) return { ok: false, error: 'Supply impact_of with impact_after.' }
      let tokens = store.getTokens(canvas.id)
      const themes = store.getTokenThemes(canvas.id)
      if (types?.length) tokens = tokens.filter((t) => types.includes(t.type))
      if (name_pattern) tokens = tokensNamed(tokens, name_pattern)
      if (!tokens.length)
        return {
          ok: true,
          data: {
            tokens: [],
            note: 'No design tokens match. Add some with create_tokens when a brief names a palette, spacing scale or type ramp, and use them as var(--name).',
          },
        }
      if (format === 'css') return { ok: true, data: tokensCss(tokens, themes) }
      if (format === 'tailwind') return { ok: true, data: tokensTailwind(tokens, themes) }
      if (format === 'markdown') return { ok: true, data: tokensMarkdown(tokens, themes) }
      return { ok: true, data: { tokens: describeTokens(tokens), ...(themes.length ? { themes } : {}) } }
    },
  },
  create_tokens: {
    access: 'edit',
    async run({ tokens }, { canvas, actor, userId, surface }) {
      const written = await runCanvasWrite(canvas.id, { type: 'create-tokens', tokens, actor })
      if (!written) return { ok: false, error: `canvas ${canvas.id} not found` }
      captureTokenResults(userId, canvas.id, surface, written.results)
      return { ok: true, data: { results: written.results }, tokenWrites: tokenWritesIn(written.results) }
    },
  },
  set_tokens: {
    access: 'edit',
    async run({ tokens }, { canvas, actor, userId, surface }) {
      const edits = tokens.map(({ new_name, ...rest }) => ({
        ...rest,
        ...(new_name !== undefined ? { newName: new_name } : {}),
      }))
      const written = await runCanvasWrite(canvas.id, { type: 'set-tokens', edits, actor })
      if (!written) return { ok: false, error: `canvas ${canvas.id} not found` }
      captureTokenResults(userId, canvas.id, surface, written.results)
      return { ok: true, data: { results: written.results }, tokenWrites: tokenWritesIn(written.results) }
    },
  },
  set_token_themes: {
    access: 'edit',
    async run({ themes, renames }, { canvas, actor, userId, surface }) {
      try {
        const set = await runCanvasWrite(canvas.id, { type: 'set-token-themes', themes, renames, actor })
        if (!set) return { ok: false, error: `canvas ${canvas.id} not found` }
        captureFeature(userId, 'token_themes_set', surface, { canvas_id: canvas.id, theme_count: set.themes.length })
        return { ok: true, data: { ok: true, themes: set.themes }, tokenWrites: 1 }
      } catch (e) {
        /* only a refusal of the list; anything else fails the tool call, its writes undone */
        if (e instanceof actions.TokenThemesError) return { ok: false, error: e.message }
        throw e
      }
    },
  },
  resolve_comment: {
    access: 'comment',
    async run({ comment_id }, { canvas, actor }) {
      const missing = { ok: false, error: `no comment with id ${comment_id} on this canvas` } as const
      const found = await persist.readComment(comment_id)
      if (!found || found.canvasId !== canvas.id) return missing
      const alreadyResolved = found.resolvedAt !== undefined
      const resolved = await actions.resolveComment(comment_id, actor.name)
      if (!resolved) return missing
      return {
        ok: true,
        data: {
          ok: true,
          id: resolved.id,
          alreadyResolved,
          resolvedBy: resolved.resolvedBy,
          resolvedAt: resolved.resolvedAt ? new Date(resolved.resolvedAt).toISOString() : undefined,
        },
      }
    },
  },
  save_decision: {
    access: 'edit',
    async run({ decision }, { canvas, actor }) {
      try {
        const saved = await actions.recordChatDecision(canvas.id, decision, actor)
        if (saved === 'disabled') return { ok: true, data: { ok: true, saved: false, note: DECISION_CAPTURE_OFF } }
        if (saved === undefined) return { ok: false, error: `no canvas with id ${canvas.id}` }
        return {
          ok: true,
          data: saved
            ? { ok: true, note: 'Saved to the canvas Memory.' }
            : { ok: true, note: 'Already in Memory — this exact decision was recorded before.' },
        }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'invalid decision' }
      }
    },
  },
}

/** A frame's earlier states as list_frame_versions answers them on both surfaces: newest first, without the HTML. */
export async function listedFrameVersions(frameId: string) {
  const versions = await persist.listFrameVersions(frameId)
  return versions.map((v) => ({
    id: v.id,
    savedBy: v.savedBy,
    savedByKind: v.savedByKind,
    savedAt: new Date(v.savedAt).toISOString(),
    width: v.width,
    height: v.height,
    htmlBytes: v.htmlBytes,
  }))
}

/** A handler with its input type erased: the surface checked the input against the tool's shape before calling. */
type CheckedHandler = {
  access: CanvasRole
  run(input: Record<string, unknown>, context: SharedToolContext): SharedToolOutcome | Promise<SharedToolOutcome>
}

/** The shared handler of a tool, if it has one. */
export function sharedToolHandler(name: string): CheckedHandler | undefined {
  return Object.hasOwn(HANDLERS, name) ? HANDLERS[name as SharedToolName] : undefined
}
