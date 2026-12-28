import { Router } from 'express'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  rotateWebhookSecret,
  testWebhook,
  updateWebhook,
} from '../webhooks.ts'

/** /api/webhooks: the settings page's CRUD over a user's outbound webhooks.
 *  The /api session gate upstream means impersonating admins can look but
 *  not change anything. */
export const webhooksRouter = Router()
const on = routesOn(webhooksRouter, '/api/webhooks')
const notFound = refuse(404, 'webhook not found')

on('GET /api/webhooks', signedIn, ({ user }) => listWebhooks(user.id))

on('POST /api/webhooks', signedIn, async ({ user, body }) => {
  const { info, secret } = await createWebhook(user.id, body)
  return { ...info, secret }
})

on(
  'PATCH /api/webhooks/:id',
  signedIn,
  async ({ user, params, body }) => (await updateWebhook(user.id, params.id, body)) ?? notFound,
)

on('DELETE /api/webhooks/:id', signedIn, async ({ user, params }) =>
  (await deleteWebhook(user.id, params.id)) ? { ok: true } : notFound,
)

on('POST /api/webhooks/:id/rotate', signedIn, async ({ user, params }) => {
  const secret = await rotateWebhookSecret(user.id, params.id)
  return secret ? { secret } : notFound
})

on(
  'POST /api/webhooks/:id/test',
  signedIn,
  async ({ user, params }) => (await testWebhook(user.id, params.id)) ?? notFound,
)
