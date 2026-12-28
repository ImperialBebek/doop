import { agentKeyOf } from '../../../../shared/agentIdentity.ts'
import { MAX_DECISION_CHARS } from '../../../../shared/designDecisions.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { listedGuidelines, readGuideline } from '../../sharedToolHandlers.ts'
import * as actions from '../../../canvas/actions.ts'
import { text, err } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerDesignSystemTools(server: McpServer, ctx: ToolContext): void {
  const { actorFrom, canvasFor, noCanvas, withFeedbackNotice, sharedHandler } = ctx

  server.registerTool(
    'list_guidelines',
    {
      title: 'List style guides',
      description:
        "List a canvas's style guides (named markdown guidelines — brand rules, style recipes) with one-line summaries. Fetch the full text of the relevant ones with get_guidelines before designing.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), ...TOOL_SHAPES.list_guidelines, agent_name: agentName.optional() },
    },
    async ({ canvas_id, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'view'))) return noCanvas(canvas_id)
      if (agent_name) actions.markGuidelinesSeen(canvas_id, agentKeyOf(actorFrom(agent_name)))
      const result = listedGuidelines(canvas_id)
      if (!result.guidelines.length) return text(result)
      return await withFeedbackNotice(text(result), canvas_id, agent_name ? actorFrom(agent_name) : undefined)
    },
  )

  server.registerTool(
    'get_guidelines',
    {
      title: 'Read a style guide',
      description:
        "Read one of the canvas's style guides in full: the style rules (palettes, fonts, layout recipes, asset URLs) every frame must follow. If get_canvas listed style guides, read the relevant ones with this BEFORE creating or restyling frames.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.get_guidelines,
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, name, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'view'))) return noCanvas(canvas_id)
      const result = readGuideline(canvas_id, name)
      if (!result.ok) return err(result.error)
      if (agent_name) actions.markGuidelinesSeen(canvas_id, agentKeyOf(actorFrom(agent_name)))
      return await withFeedbackNotice(text(result.data), canvas_id, agent_name ? actorFrom(agent_name) : undefined)
    },
  )

  server.registerTool(
    'set_guidelines',
    {
      title: 'Create or replace a style guide',
      description:
        "Create, replace or delete a named style guide on a canvas (markdown, max 24,000 chars; empty string deletes). Write rules other designers and agents can execute directly: palette hexes, font <link>s, ready-to-paste <style> blocks, logo asset URLs (upload files with upload_asset first and reference the returned URLs), layout recipes, do/don't lists.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.set_guidelines,
        agent_name: agentName,
      },
    },
    sharedHandler('set_guidelines'),
  )

  server.registerTool(
    'get_tokens',
    {
      title: 'List design tokens',
      description:
        "A canvas's design tokens: its named design values (color, opacity, radius, spacing, container, breakpoint, font family/weight/size, line height, letter spacing), each a CSS custom property frames use as var(--name), with its value per theme (light, dark, …) where one differs. Filter by type or a name glob; export as JSON (default), a :root CSS block with one block per theme, a Tailwind v4 @theme block, or markdown tables for a styleguide.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.get_tokens,
        agent_name: agentName.optional(),
      },
    },
    sharedHandler('get_tokens'),
  )

  server.registerTool(
    'create_tokens',
    {
      title: 'Create design tokens',
      description:
        'Add design tokens to a canvas: each needs a CSS custom property name (--color-primary), a type and a value (a CSS value — "#0177d3", "oklch(…)", "8px", 600 — or var(--other) to alias another token, which must exist already or come earlier in the batch). Order matters: semantic colors before palette colors, neutrals before primary, secondary and accent; other types smallest value first. Names follow Tailwind v4 namespaces (--color-*, --spacing-*, --radius-*, --font-*, --text-* for sizes, --leading-*, --tracking-*, --container-*, --breakpoint-*). Reuse existing tokens before creating new ones; a name already in use is an error. Returns one result per entry.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.create_tokens,
        agent_name: agentName,
      },
    },
    sharedHandler('create_tokens'),
  )

  server.registerTool(
    'set_tokens',
    {
      title: 'Change, rename or delete design tokens',
      description:
        'Update existing design tokens by name, applied in order: set `value` (or `type`, `description`, `themes`) to change one, `new_name` to rename it (every frame and alias follows), `delete: true` to remove it (refused while another token aliases it). Every frame that names a changed token is restyled at once. Returns one result per entry; errors are reported in-band.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.set_tokens,
        agent_name: agentName,
      },
    },
    sharedHandler('set_tokens'),
  )

  server.registerTool(
    'set_token_themes',
    {
      title: 'Set the design token themes',
      description:
        'Replace the canvas\'s token themes (light, dark, compact, …) and their order. A token carries a value per theme where it differs from its default (set them with create_tokens / set_tokens `themes`); a frame switches theme with data-doop-theme="<theme>" on its <html>, or on one subtree. A theme that leaves the list takes its values with it.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.set_token_themes,
        agent_name: agentName,
      },
    },
    sharedHandler('set_token_themes'),
  )

  server.registerTool(
    'save_decision',
    {
      title: 'Save a design decision',
      description: `Record a design decision and why it was made, so humans and later agents know what the canvas committed to and the reason: a change your human asked for while talking to YOU ("rounder corners", "less purple, more white and blue", "stop using italic serif"), or a direction you chose (the exemplar you followed, the mood, the accent) with the reason it won. Doop's UI feedback is captured automatically, but you are the only one who hears your own conversation, so record a requested change AFTER you have made it. It lands in the canvas's Memory; recurring preferences become suggested style rules. A decision is the why, not a store for values: the palette, fonts and scale live in tokens (create_tokens, set_tokens). Save one decision and its rationale per call, at most ${MAX_DECISION_CHARS} characters, split by topic. Design taste only — not one-off content edits like typo fixes or copy changes.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.save_decision,
        agent_name: agentName,
      },
    },
    sharedHandler('save_decision'),
  )
}
