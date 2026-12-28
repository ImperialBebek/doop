import { z } from 'zod'
import {
  MAX_NAME,
  normalizeSchedule,
  normalizeSteps,
  normalizeTrigger,
  type Automation,
  type AutomationRun,
  type AutomationTrigger,
  type Schedule,
  type Step,
} from '../automations.ts'
import { anyNumber, filled, flag, orIgnored, readBy, readByWrite } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A person's automations: steps that run on a schedule, when a frame is approved, or when a page's
   numbers cross a line (shared/automations.ts). Each is a 404 for anyone but its owner. */

/** What to set of an automation. Whether the canvases it names are the caller's is the write's to
 *  check. */
const fields = z
  .object({
    name: filled('name is required').overwrite((name) => name.slice(0, MAX_NAME)),
    enabled: flag,
    trigger: readBy(normalizeTrigger, readByWrite<AutomationTrigger>()),
    schedule: readBy(normalizeSchedule, readByWrite<Schedule>()),
    steps: readBy(normalizeSteps, readByWrite<Step[]>()),
  })
  .partial()
export type AutomationFields = z.output<typeof fields>

const automation = json<Automation>()

export const automationRoutes = {
  'GET /api/automations': { answer: json<Automation[]>() },
  'POST /api/automations': { body: fields, answer: automation },
  'GET /api/automations/:id': { answer: automation },
  'PATCH /api/automations/:id': { body: fields, answer: automation },
  'DELETE /api/automations/:id': { answer: json<{ ok: true }>() },
  /** newest first, a page at a time: those started before this time */
  'GET /api/automations/:id/runs': {
    query: z.object({ before: orIgnored(anyNumber) }),
    answer: json<AutomationRun[]>(),
  },
  /** run it now: the approvals it has not taken up yet, or its steps. Answered as the run starts */
  'POST /api/automations/:id/run': { answer: json<AutomationRun>() },
} satisfies RouteTable
