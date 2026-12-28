import { Router } from 'express'
import { capture } from '../../ops/analytics.ts'
import { getOnboardingProfile, saveOnboardingProfile } from '../onboardingProfiles.ts'
import { parseOnboardingAnswers, skippedOnboardingSteps, type OnboardingAnswers } from '../../../shared/onboarding.ts'

/** `/api/me/onboarding`: the questionnaire's answers for the signed-in
 *  account. GET says whether Home still has to ask; PUT records the answers
 *  (both optional) and tells PostHog, as one event and as person
 *  properties, so a cohort such as "vibe coders making landing pages" is a filter. */
export const onboardingRouter = Router()

onboardingRouter.get('/', async (req, res, next) => {
  try {
    res.json({ profile: await getOnboardingProfile(req.user!.id) })
  } catch (e) {
    next(e)
  }
})

onboardingRouter.put('/', async (req, res, next) => {
  const answers = parseOnboardingAnswers(req.body)
  if (!answers) return res.status(400).json({ error: 'those answers are not ones the questionnaire offers' })
  try {
    const previous = await getOnboardingProfile(req.user!.id)
    const profile = await saveOnboardingProfile(req.user!.id, answers)
    capture(req.user!.id, 'onboarding_completed', onboardingEventProperties(answers, previous !== null))
    res.json({ profile })
  } catch (e) {
    next(e)
  }
})

/** PostHog's shape: snake_case event properties, plus `$set` so the same
 *  answers sit on the person for cohorts and the lifecycle workflows. */
function onboardingEventProperties(answers: OnboardingAnswers, updated: boolean) {
  const person = { onboarding_role: answers.role, onboarding_intent: answers.intent }
  return {
    role: answers.role,
    intent: answers.intent,
    skipped_steps: skippedOnboardingSteps(answers),
    /* a second pass from Settings, not a first answer */
    updated,
    $set: person,
  }
}
