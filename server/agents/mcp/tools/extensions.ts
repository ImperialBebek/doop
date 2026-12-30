import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { extensions, type McpToolHelpers } from '../../../extensions.ts'
import { frameSummary } from '../../canvasOverview.ts'
import { agentName, type ToolContext } from '../context.ts'
import { imports } from '../rateLimits.ts'
import { text, textWithNudge, err } from '../responses.ts'

/** Expose the subset of request helpers shared by all integrations. */
export function registerExtensionTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, actorFrom, canvasFor, noCanvas, withStatusNudge } = ctx
  const extensionHelpers: McpToolHelpers = {
    ownerId,
    agentName,
    previewMeta: ctx.previewMeta,
    withPreview: ctx.withPreview,
    actorFrom,
    canvasFor,
    noCanvas,
    err,
    text,
    textWithNudge,
    withFeedback: (result) => Promise.resolve(result),
    withStatusNudge,
    frameSummary,
    takeImportSlot: (key) => imports.take(key),
  }
  for (const extension of extensions) extension.registerMcpTools?.(server, extensionHelpers)
}
