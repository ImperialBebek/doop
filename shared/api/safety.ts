import { z } from 'zod'
import { REPORT_KINDS } from '../contentSafety.ts'
import { json, type RouteTable } from './route.ts'

const state = json<{
  termsVersion: string
  termsAccepted: boolean
  blockedUsers: { id: string; name: string }[]
}>()

const id = z.string().trim().min(1).max(128)
const reportSchema = z.object({
  canvasId: id,
  kind: z.enum(REPORT_KINDS),
  targetId: id,
  reason: z.string().trim().min(1).max(100),
  details: z.string().trim().max(1000).default(''),
})
const blockSchema = z.object({ canvasId: id, userId: id })

export const safetyRoutes = {
  'GET /api/safety': { answer: state },
  'POST /api/safety/terms': { body: z.object({ version: z.string() }), answer: state },
  'POST /api/safety/blocks': { body: blockSchema, answer: json<{ ok: true }>() },
  'DELETE /api/safety/blocks/:id': { answer: json<{ ok: true }>() },
  'POST /api/safety/reports': { body: reportSchema, answer: json<{ id: string }>() },
} satisfies RouteTable
