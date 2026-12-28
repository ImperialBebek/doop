import { Router } from 'express'
import { capture } from '../../ops/analytics.ts'
import { routesOn, signedIn } from '../../http/apiRoute.ts'
import { getOnboardingProfile, saveOnboardingProfile } from '../onboardingProfiles.ts'
import { skippedOnboardingSteps, type OnboardingAnswers } from '../../../shared/onboarding.ts'

/** `/api/me/onboarding`: the questionnaire's answers for the signed-in
 *  account. GET says whether Home still has to ask; PUT records the answers
 *  (both optional) and tells PostHog, as one event and as person
 *  properties, so a cohort such as "vibe coders making landing pages" is a filter. */
export const onboardingRouter = Router()
const on = routesOn(onboardingRouter, '/api/me/onboarding')

on('GET /api/me/onboarding', signedIn, async ({ user }) => ({ profile: await getOnboardingProfile(user.id) }))

on('PUT /api/me/onboarding', signedIn, async ({ user, body: answers }) => {
  const previous = await getOnboardingProfile(user.id)
  const profile = await saveOnboardingProfile(user.id, answers)
  capture(user.id, 'onboarding_completed', onboardingEventProperties(answers, previous !== null))
  return { profile }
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
