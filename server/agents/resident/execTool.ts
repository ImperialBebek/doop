import type Anthropic from '@anthropic-ai/sdk'
import * as actions from '../../canvas/actions.ts'
import { uncheckedKey } from '../changeChecks.ts'
import { restOn } from '../../db/writes/journal.ts'
import { runOperation } from '../../canvas/workBudget.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { type RunState, WEBSITE_TOOLS, websiteOf, uncheckedChanges, stillToCheckOn } from './runState.ts'
import { checkedInput, RESIDENT_TOOL_NAMES } from './toolSchemas.ts'
import { canReadCanvas, readerOf, FRAME_NOT_READABLE, canvasReadElsewhere, withCanvasHeld } from './toolAccess.ts'
import { runResidentTool } from './toolHandlers.ts'

/* Only reads, status updates and reports to Doop may precede an answer-only finish. Check before dispatch
   so even a malformed edit counts as an attempt, on both the API and desktop paths. */
const BEFORE_ANSWER = new Set([
  'set_status',
  'mark_correction',
  'report_issue',
  'share_feedback',
  'list_frames',
  'get_canvas',
  'get_frame_images',
  'inspect_frame',
  'get_frame_html',
  'screenshot_frame',
  'list_frame_versions',
  'get_prototype',
  'export_layer',
  'view_website',
  'list_components',
  'get_component',
  'screenshot_component',
  'list_guidelines',
  'get_guidelines',
  'list_fonts',
  'get_tokens',
  'list_backgrounds',
  'search_icons',
  'search_logos',
  'search_images',
  'search_inspiration',
  'list_posthog_pages',
  'get_page_insights',
])

export async function execTool(
  given: Anthropic.ToolUseBlockParam,
  canvasId: string,
  actor: ReturnType<typeof actions.resolveActor>,
  runState: RunState,
): Promise<Anthropic.ToolResultBlockParam> {
  const checked = checkedInput(given.name, given.input)
  const block = checked.ok ? { ...given, input: checked.input } : given
  const input = block.input as { frame_id: string } & Record<string, string>
  const fail = (msg: string): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content: msg,
    is_error: true,
  })
  const ok = (content: Anthropic.ToolResultBlockParam['content']): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content,
  })

  if (runState.noChange?.answer) return fail('Already answered without changes. End your turn.')
  if (block.name === 'finish_without_changes') {
    if (!checked.ok) return fail(checked.error)
    if (!runState.noChange) return fail('Only available for one standalone request before any edit attempt.')
    /* Sonnet sometimes includes the closing tool tags in a long review. */
    const answer = (checked.input as { answer: string }).answer.replace(/<\/answer>\s*<\/invoke>$/, '').trimEnd()
    if (!answer) return fail('Include your reply to the person.')
    runState.noChange.answer = answer
    return ok('Your answer will appear in chat. End your turn now.')
  }
  if (!BEFORE_ANSWER.has(block.name)) delete runState.noChange

  const toCheckBefore = uncheckedKey(uncheckedChanges(runState, canvasId))
  /* a read of another canvas goes only where the person the run works for can look */
  const elsewhere = checked.ok ? await canvasReadElsewhere(block.name, block.input, canvasId) : undefined
  const reader = readerOf(runState)
  const outOfReach = !!elsewhere && !(reader && (await canReadCanvas(reader, elsewhere)))
  /* one tool call is one operation, as over MCP: a work budget of its own (server/canvas/workBudget.ts) */
  /* a write refused for what it would leave behind was undone with its operation: the agent
     hears why (shared/writeRefusal.ts) */
  const answered = !checked.ok
    ? fail(checked.error)
    : outOfReach
      ? fail(
          typeof input.canvas_id === 'string'
            ? `no canvas with id ${input.canvas_id} that the person you work for can view`
            : FRAME_NOT_READABLE,
        )
      : await withCanvasHeld(
          elsewhere,
          block.name,
          () =>
            runOperation(`resident ${block.name}`, canvasId, () => {
              if (!BEFORE_ANSWER.has(block.name)) restOn(canvasId)
              return runResidentTool(canvasId, block, actor, runState, input, elsewhere, ok, fail)
            }).catch((error: unknown) => {
              if (error instanceof WriteRefusedError || error instanceof RetryLaterError) return fail(error.message)
              throw error
            }),
          fail,
          input,
        )
  /* a call that changed what is left to look at says what is left: the desktop harness
     has no turn of its own to be reminded in */
  const result =
    !answered.is_error && uncheckedKey(uncheckedChanges(runState, canvasId)) !== toCheckBefore
      ? withNote(answered, stillToCheckOn(runState, canvasId))
      : answered
  /* a website the run could not reach, reached on a later call */
  if (WEBSITE_TOOLS.has(block.name) && !result.is_error) runState.blockedWebsites.delete(websiteOf(block))
  /* Only registered tool names can leave the run. The error text stays local
     to group retries. Rejected parameters and empty searches are not failures. */
  if (checked.ok && result.is_error && !runState.signals?.searchMisses.delete(block.id))
    runState.signals?.failures.add(
      RESIDENT_TOOL_NAMES.includes(block.name) ? block.name : 'unknown',
      toolErrorText(result.content),
    )
  return result
}

/** A tool result with a line of text after what it answered. */
function withNote(result: Anthropic.ToolResultBlockParam, note: string): Anthropic.ToolResultBlockParam {
  const content = result.content
  if (typeof content === 'string' || content === undefined)
    return { ...result, content: content ? `${content}\n${note}` : note }
  return { ...result, content: [...content, { type: 'text', text: note }] }
}

/** The error a failed tool answered with, short enough to read at a glance. */
function toolErrorText(content: Anthropic.ToolResultBlockParam['content']): string {
  const text =
    typeof content === 'string'
      ? content
      : (content ?? [])
          .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
          .join(' ')
          .trim()
  return (text || 'the tool failed without saying why').slice(0, 500)
}
