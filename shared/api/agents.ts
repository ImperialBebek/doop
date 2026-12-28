import { z } from 'zod'
import { AGENT_ROLES, isJobWorker, mentionsFor, type AgentRole } from '../agents.ts'
import {
  isAgentHandle,
  MAX_AGENT_BLURB,
  MAX_AGENT_BRIEF,
  MAX_AGENT_NAME,
  type BuiltInAgent,
  type CustomAgent,
} from '../customAgents.ts'
import { isPlain, libraryQuery, oneLine } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A team's agents: the custom ones of a workspace or a person (shared/customAgents.ts), and the
   same team's changes to the built-in ones. */

const NAME_RULE = `name the agent in 2 to ${MAX_AGENT_NAME} characters, without @`
const HANDLE_RULE = 'the handle is 2 to 24 lowercase letters and digits, starting with a letter'
const BLURB_RULE = 'add a one-line description'
const BRIEF_RULE = 'describe what the agent does in a sentence or two'
const COLOR_RULE = 'pick a color'

/** A name no built-in agent or server job already works under. */
function freeName(name: string): boolean {
  const key = name.toLowerCase()
  return !isJobWorker(name) && !AGENT_ROLES.some((role) => role.name.toLowerCase() === key)
}

/** A handle no built-in agent answers to already. */
const freeHandle = (handle: string) => !AGENT_ROLES.some((role) => mentionsFor(role).includes(handle))

/** On for `true` alone. */
const onlyTrue = z.boolean().catch(false)

/** What can change once an agent exists; the handle and the name stay. */
const editable = {
  blurb: oneLine(BLURB_RULE)
    .min(1, BLURB_RULE)
    .max(MAX_AGENT_BLURB, `keep the description under ${MAX_AGENT_BLURB} characters`),
  /* line breaks are kept: instructions read better as a list */
  brief: z
    .string(BRIEF_RULE)
    .trim()
    .min(20, BRIEF_RULE)
    .max(MAX_AGENT_BRIEF, `keep the instructions under ${MAX_AGENT_BRIEF} characters`),
  color: z
    .string(COLOR_RULE)
    .regex(/^#[0-9a-f]{6}$/i, COLOR_RULE)
    .toUpperCase(),
}
const changes = z.object({ ...editable, reviewer: onlyTrue }).partial()

/** Checked against the built-in team here, and against the scope's own agents by the write. */
const newAgent = z.object({
  name: oneLine(NAME_RULE)
    .min(2, NAME_RULE)
    .max(MAX_AGENT_NAME, NAME_RULE)
    .refine((name) => isPlain(name) && !name.includes('@'), NAME_RULE)
    .refine(freeName, { error: ({ input }) => `${String(input)} is already on the team` }),
  handle: z
    .string(HANDLE_RULE)
    .overwrite((handle) => handle.trim().replace(/^@+/, '').toLowerCase())
    .refine(isAgentHandle, HANDLE_RULE)
    .refine(freeHandle, { error: ({ input }) => `@${String(input)} already belongs to a built-in agent` }),
  ...editable,
  reviewer: onlyTrue.default(false),
})
export type CustomAgentInput = z.output<typeof newAgent>
export type CustomAgentPatch = z.output<typeof changes>

/** The same for a built-in agent, and whether the team has it switched off. */
const builtInChanges = changes.extend({ disabled: onlyTrue.optional() })
export type BuiltInAgentPatch = z.output<typeof builtInChanges>

const NOT_SAVED = 'the agent could not be saved — try again'

export const agentRoutes = {
  'GET /api/agents': { query: libraryQuery, answer: json<CustomAgent[]>() },
  'POST /api/agents': { query: libraryQuery, body: newAgent, answer: json<CustomAgent>(), failure: NOT_SAVED },
  'PATCH /api/agents/:handle': {
    query: libraryQuery,
    body: changes,
    answer: json<CustomAgent>(),
    failure: NOT_SAVED,
  },
  'DELETE /api/agents/:handle': {
    query: libraryQuery,
    answer: json<{ ok: true }>(),
    failure: 'the agent could not be removed — try again',
  },

  /* the built-in agents as this team has them: on or off, and edited */
  'GET /api/agents/builtin': { query: libraryQuery, answer: json<BuiltInAgent[]>() },
  'PATCH /api/agents/builtin/:id': {
    query: libraryQuery,
    body: builtInChanges,
    answer: json<BuiltInAgent>(),
    failure: NOT_SAVED,
  },
  /** undo the team's edits; on or off stays */
  'DELETE /api/agents/builtin/:id': { query: libraryQuery, answer: json<BuiltInAgent>(), failure: NOT_SAVED },

  /** the team that works on a canvas: the built-in agents it has on, then its custom ones */
  'GET /api/canvases/:id/agents': { answer: json<AgentRole[]>() },
} satisfies RouteTable
