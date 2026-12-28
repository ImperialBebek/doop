import { emailChangeAvailable } from '../emailChange.ts'
import express from 'express'
import { AvatarInputError, clearAvatar, setAvatar } from '../avatars.ts'
import { MAX_AVATAR_BYTES, avatarUrl } from '../../../shared/avatar.ts'
import { isAdmin } from '../../workspaces/access.ts'
import { getUserName } from '../auth.ts'
import * as workspaces from '../../workspaces/workspaces.ts'
import * as billing from '../../workspaces/billing.ts'
import { reportError } from '../../ops/errorReports.ts'
import { onboardingRouter } from './onboarding.ts'
import { productFeedbackEnabled, productFeedbackRouter } from './productFeedback.ts'
import * as userEvents from '../../http/userEvents.ts'
import { refreshPresenceImage } from '../../realtime/presence.ts'

export function mountMeRoutes(app: express.Express): void {
  /* Home's push channel: tells an open dashboard its canvas list changed */
  app.get('/api/me/events', userEvents.subscribe)

  app.get('/api/me', async (req, res) => {
    const { id, name, email, image } = req.user!
    res.json({
      id,
      name,
      email,
      image: avatarUrl(image),
      admin: isAdmin(req.user),
      /* 'team' while a member of a live paid workspace — the account menu's plan line */
      plan: workspaces.planFor(id),
      /* whether this server sells plans at all: no Upgrade anywhere without it */
      billing: billing.billingEnabled(),
      /* whether a note from the Feedback button has somewhere to go */
      feedback: productFeedbackEnabled(),
      /* whether the sign-in email can be changed: its links need somewhere to go */
      emailChange: emailChangeAvailable(),
      /* the SPA cannot infer this: impersonation swaps the session cookie
         outright, so everything else on this response describes the person
         being viewed, not the admin doing the viewing */
      impersonating: req.impersonatedBy ? { byName: (await getUserName(req.impersonatedBy)) ?? 'an admin' } : undefined,
    })
  })

  /* the onboarding questionnaire's answers: asked once on Home, editable in Settings */
  app.use('/api/me/onboarding', onboardingRouter)
  /* the Feedback button: a person's note, emailed to FEEDBACK_EMAIL */
  app.use('/api/product-feedback', productFeedbackRouter)

  /* The profile photo: raw image bytes in, the face's URL out. Rooms the
     person is in see the new face at once; the session the browser holds is
     re-read by the page, since better-auth serves it from the row. */
  app.post('/api/me/avatar', express.raw({ type: () => true, limit: MAX_AVATAR_BYTES + 1024 }), async (req, res) => {
    try {
      const image = await setAvatar(req.user!.id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0))
      refreshPresenceImage(req.user!.id, image)
      res.json({ image })
    } catch (e) {
      if (e instanceof AvatarInputError) res.status(400).json({ error: e.message })
      else {
        reportError(e, { where: 'avatar.upload', req })
        res.status(500).json({ error: 'the photo could not be saved — try again' })
      }
    }
  })

  app.delete('/api/me/avatar', async (req, res, next) => {
    try {
      await clearAvatar(req.user!.id)
      refreshPresenceImage(req.user!.id, undefined)
      res.json({ ok: true })
    } catch (e) {
      next(e)
    }
  })
}
