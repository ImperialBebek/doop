/**
 * Skills: named instructions a workspace (or a person, for their personal
 * canvases) writes once and asks for by name. Writing `/handle` in a request
 * adds that skill's instructions to the run that does the work, whichever
 * agent takes it. See .context/reference/skills.md.
 *
 * The handle is fixed once a skill exists: queued work may name it.
 */
import type { AgentScope } from './customAgents.ts'

export const MAX_SKILLS = 50
const MAX_SKILLS_PER_RUN = 5
export const MAX_SKILL_DESCRIPTION = 120
export const MAX_SKILL_BODY = 8000

/** a lowercase word that may carry hyphens: brand-check */
const HANDLE = '[a-z][a-z0-9-]{1,31}'
const WHOLE_HANDLE = new RegExp(`^${HANDLE}$`)
export const isSkillHandle = (text: string) => WHOLE_HANDLE.test(text)

export interface Skill {
  handle: string
  description: string
  body: string
  createdAt: number
  updatedAt: number
}

/** A skill as a canvas's /handle menu lists it: never its body. */
export type OfferedSkill = Pick<Skill, 'handle' | 'description'>

/** The skills a request on a canvas can name, and the scope this viewer may add one to: a member's
 *  workspace, an owner's own, or null when they may not. */
export interface CanvasSkills {
  skills: OfferedSkill[]
  addIn: AgentScope | null
}

/* a /handle starts the text or follows whitespace or "(", and ends at
   whitespace, the end or punctuation that itself ends there, so /c/abc,
   https://x.com/brand and /brand.html are not skills */
const MENTION = new RegExp(`(?:^|[\\s(])/(${HANDLE})(?=[.,;:!?)]*(?:$|\\s))`, 'g')

/** Every `/handle` the text names, in order of first appearance. Only
 *  candidates: the server keeps the ones the canvas's scope has. */
export function skillHandlesIn(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(MENTION), (match) => match[1] ?? ''))]
}

/* the same rule as MENTION, for a handle still being typed: the slash starts
   the text or follows whitespace or "(", and only handle characters follow */
const PARTIAL = /(?:^|[\s(])\/([a-z0-9-]*)$/

/** The `/handle` being typed just before the caret, for the composer's skill
 *  menu: where its slash is and what follows it. */
export function partialHandleAt(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret)
  const match = PARTIAL.exec(before)
  if (!match) return undefined
  const query = match[1] ?? ''
  return { start: before.length - query.length - 1, query }
}

/** The system block for the skills a run's requests name with `/handle`, or
 *  undefined when they name none of `skills` (the canvas's). A handle with no
 *  skill is left as text; past MAX_SKILLS_PER_RUN the rest are too. */
export function skillsBlock(skills: Skill[], text: string): string | undefined {
  const named = skillHandlesIn(text)
    .map((handle) => skills.find((skill) => skill.handle === handle))
    .filter((skill): skill is Skill => !!skill)
    .slice(0, MAX_SKILLS_PER_RUN)
  if (!named.length) return undefined
  return [
    '# Skills requested for this work',
    "These skills were asked for by name (`/handle` in the request or in your role's instructions). Follow their instructions for this work, alongside everything above.",
    ...named.map((skill) => `## /${skill.handle}: ${skill.description}\n\n${skill.body}`),
  ].join('\n\n')
}
