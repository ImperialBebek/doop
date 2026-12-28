import { Router } from 'express'
import { refuse, routesOn } from '../../http/apiRoute.ts'
import { library } from '../../http/middleware/gates.ts'
import { createSkill, deleteSkill, listSkills, updateSkill } from '../skills.ts'

/** /api/skills: the skills Settings and Workspace manage. `?workspace=` names
 *  a workspace's (members only); without it they are the signed-in person's
 *  own, used on their personal canvases. Nothing on a canvas shows skills, so
 *  no room hears about changes: a run reads them when it starts. */
export const skillsRouter = Router()
const on = routesOn(skillsRouter, '/api/skills')

on('GET /api/skills', library, ({ scope, user }) => listSkills(scope, user.id))

on('POST /api/skills', library, ({ scope, allowed, user, body }) => createSkill(scope, user.id, body, allowed))

on(
  'PATCH /api/skills/:handle',
  library,
  async ({ scope, allowed, user, params, body }) =>
    (await updateSkill(scope, user.id, params.handle, body, allowed)) ?? refuse(404, 'skill not found'),
)

on('DELETE /api/skills/:handle', library, async ({ scope, allowed, user, params }) =>
  (await deleteSkill(scope, user.id, params.handle, allowed)) ? { ok: true } : refuse(404, 'skill not found'),
)
