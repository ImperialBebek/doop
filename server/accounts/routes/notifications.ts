import { Router } from 'express'
import { routesOn, signedIn } from '../../http/apiRoute.ts'
import { mailerConfigured } from '../../ops/mailer.ts'
import { getNotificationPrefs, saveNotificationPrefs } from '../notificationPrefs.ts'
import type { NotificationPrefs, NotificationSettings } from '../../../shared/notifications.ts'

/** /api/notifications: the settings page's view of a user's notification switches. */

export const notificationsRouter = Router()
const on = routesOn(notificationsRouter, '/api/notifications')

function settings(prefs: NotificationPrefs): NotificationSettings {
  return { ...prefs, emailConfigured: mailerConfigured }
}

on('GET /api/notifications', signedIn, async ({ user }) => settings(await getNotificationPrefs(user.id)))

on('PUT /api/notifications', signedIn, async ({ user, body }) => {
  await saveNotificationPrefs(user.id, body)
  return settings(body)
})
