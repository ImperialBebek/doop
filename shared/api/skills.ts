import { z } from 'zod'
import { isSkillHandle, MAX_SKILL_BODY, MAX_SKILL_DESCRIPTION, type CanvasSkills, type Skill } from '../skills.ts'
import { isPlain, libraryQuery } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* Skills: named instructions a workspace or a person writes once (shared/skills.ts). */

const HANDLE_RULE = 'the handle is 2 to 32 lowercase letters, digits and hyphens, starting with a letter'
const DESCRIPTION_RULE = `describe the skill in 1 to ${MAX_SKILL_DESCRIPTION} characters`
const MIN_SKILL_BODY = 20
const BODY_RULE = `write the instructions in ${MIN_SKILL_BODY} to ${MAX_SKILL_BODY} characters`

/** What can change once a skill exists; the handle stays. */
const editable = z.object({
  description: z
    .string(DESCRIPTION_RULE)
    .trim()
    /* before whitespace is squashed, so a stray bell or escape is refused rather than turned
       into a space */
    .refine(isPlain, 'keep the description to one plain line')
    .overwrite((description) => description.replace(/\s+/g, ' '))
    .min(1, DESCRIPTION_RULE)
    .max(MAX_SKILL_DESCRIPTION, DESCRIPTION_RULE),
  /* line breaks are kept: instructions read better as a list */
  body: z.string(BODY_RULE).trim().min(MIN_SKILL_BODY, BODY_RULE).max(MAX_SKILL_BODY, BODY_RULE),
})
/** Checked against the scope's other skills by the write. */
const newSkill = z.object({
  handle: z
    .string(HANDLE_RULE)
    .overwrite((handle) => handle.trim().replace(/^\/+/, '').toLowerCase())
    .refine(isSkillHandle, HANDLE_RULE),
  ...editable.shape,
})
const changes = editable.partial()
export type SkillInput = z.output<typeof newSkill>
export type SkillPatch = z.output<typeof changes>

const NOT_SAVED = 'the skill could not be saved — try again'

export const skillRoutes = {
  'GET /api/skills': { query: libraryQuery, answer: json<Skill[]>() },
  'POST /api/skills': { query: libraryQuery, body: newSkill, answer: json<Skill>(), failure: NOT_SAVED },
  'PATCH /api/skills/:handle': { query: libraryQuery, body: changes, answer: json<Skill>(), failure: NOT_SAVED },
  'DELETE /api/skills/:handle': {
    query: libraryQuery,
    answer: json<{ ok: true }>(),
    failure: 'the skill could not be removed — try again',
  },
  'GET /api/canvases/:id/skills': { answer: json<CanvasSkills>() },
} satisfies RouteTable
