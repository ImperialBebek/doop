import { unclosedUses } from './componentEngine.ts'
import { USE_TAG, type ComponentIssue } from './components.ts'

/**
 * An agent's write refused before anything of it was saved, carrying what to tell the agent.
 * Thrown inside the write, so the operation's write boundary (server/db/writes/journal.ts) undoes what it
 * had begun; the MCP tool boundary (server/agents/toolLoads.ts), the component tools (`runComponentTool`)
 * and the resident's tool call answer with the message. A canvas actor running the same command
 * answers it as a `refused` refusal, which the server throws again as this
 * (server/canvas/actor/actorHostCommands.ts `throwRefusal`).
 */
export class WriteRefusedError extends Error {
  override name = 'WriteRefusedError'
  /** the stream it is refused for, where that one is abandoned: with it settled, the write goes in */
  readonly abandoned?: AbandonedStream

  constructor(message: string, abandoned?: AbandonedStream) {
    super(message)
    this.abandoned = abandoned
  }
}

/** A stream nobody sends to any more (shared/frameCommands.ts `isAbandoned`), as it stood when it was found so. */
export interface AbandonedStream {
  frameId: string
  /** when it last received a chunk: it is settled only while that is still so */
  lastActivity: number
}

/** What a `<doop-use>` left open does once saved, by where it is written: `subject` is "it" or
 *  "each". */
const UNCLOSED_CONSEQUENCE = {
  /* the engine reads it as self-closing (a frame, and an instance override's markup) */
  frame: (subject: string) =>
    `Saved, ${subject} would be placed with no slot content, and the markup meant for its slots would land after it.`,
  /* a template is parsed first, which closes it at its parent's end */
  template: (subject: string) =>
    `Saved, ${subject} would be closed where its parent ends, taking whatever follows it into its slots.`,
}

/** What to tell an agent whose whole write leaves these `<doop-use>` open (their components, as
 *  written): a breakage that would otherwise only show in a screenshot. */
export function unclosedUseRefusal(refs: readonly string[], target: keyof typeof UNCLOSED_CONSEQUENCE): string {
  const tags = refs.map((ref) => (ref ? `<${USE_TAG} component="${ref}">` : `a <${USE_TAG}>`))
  return [
    `Refused, nothing was written: ${tags.join(', ')} ${refs.length === 1 ? 'is' : 'are'} opened and never closed with </${USE_TAG}> (or one nested inside it is: the tags are counted in pairs).`,
    UNCLOSED_CONSEQUENCE[target](refs.length === 1 ? 'it' : 'each'),
    `Close each with </${USE_TAG}> where its content ends, or write it self-closing (<${USE_TAG} component="…" />) when it has none, then send the HTML again.`,
  ].join('\n')
}

/** Refuse the write whose expansion reported a `<doop-use>` left open (`unclosed_use`). */
export function refuseUnclosedUses(issues: readonly ComponentIssue[]): void {
  const refs = issues.filter((issue) => issue.code === 'unclosed_use').map((issue) => issue.component ?? '')
  if (refs.length) throw new WriteRefusedError(unclosedUseRefusal(refs, 'frame'))
}

/** Refuse a component template that leaves a `<doop-use>` open. It is parsed before it is kept,
 *  which closes the tag at its parent's end, and every instance would inherit that guess. */
export function refuseUnclosedTemplate(template: string): void {
  const refs = unclosedUses(template)
  if (refs.length) throw new WriteRefusedError(unclosedUseRefusal(refs, 'template'))
}
