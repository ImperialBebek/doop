import type express from 'express'
import { avatarUrl } from '../../../shared/avatar.ts'
import { isAdmin } from '../../workspaces/access.ts'
import { routesOn, SENT, signedIn } from '../../http/apiRoute.ts'
import { getUserName } from '../auth.ts'
import { clearAvatar, setAvatar } from '../avatars.ts'
import * as billing from '../../workspaces/billing.ts'
import { emailChangeAvailable } from '../emailChange.ts'
import { onboardingRouter } from './onboarding.ts'
import { productFeedbackEnabled, productFeedbackRouter } from './productFeedback.ts'
import { refreshPresenceImage } from '../../realtime/presence.ts'
import * as userEvents from '../../http/userEvents.ts'
import * as workspaces from '../../workspaces/workspaces.ts'

export function mountMeRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('GET /api/me/events', signedIn, ({ req, res }) => {
    userEvents.subscribe(req, res)
    return SENT
  })

  on('GET /api/me', signedIn, async ({ user, req }) => ({
    id: user.id,
    name: user.name,
    email: user.email,
    image: avatarUrl(user.image),
    admin: isAdmin(user),
    plan: workspaces.planFor(user.id),
    billing: billing.billingEnabled(),
    feedback: productFeedbackEnabled(),
    emailChange: emailChangeAvailable(),
    impersonating: req.impersonatedBy ? { byName: (await getUserName(req.impersonatedBy)) ?? 'an admin' } : undefined,
  }))

  /* the onboarding questionnaire's answers: asked once on Home, editable in Settings */
  app.use('/api/me/onboarding', onboardingRouter)
  /* the Feedback button: a person's note, emailed to FEEDBACK_EMAIL */
  app.use('/api/product-feedback', productFeedbackRouter)

  /* Rooms the person is in see the new face at once; the session the browser
     holds is re-read by the page, since better-auth serves it from the row. */
  on('POST /api/me/avatar', signedIn, async ({ user, file }) => {
    const image = await setAvatar(user.id, file)
    refreshPresenceImage(user.id, image)
    return { image }
  })

  on('DELETE /api/me/avatar', signedIn, async ({ user }) => {
    await clearAvatar(user.id)
    refreshPresenceImage(user.id, undefined)
    return { ok: true }
  })
}
