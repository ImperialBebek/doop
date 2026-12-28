import { eq } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { onboardingProfiles } from '../db/schema.ts'
import { onboardingAnswers } from '../../shared/api/me.ts'
import { EMPTY_ONBOARDING_ANSWERS, type OnboardingAnswers, type OnboardingProfile } from '../../shared/onboarding.ts'

/** The questionnaire's row for an account, or null while it is still to be asked. */
export async function getOnboardingProfile(userId: string): Promise<OnboardingProfile | null> {
  const [row] = await db.select().from(onboardingProfiles).where(eq(onboardingProfiles.userId, userId))
  if (!row) return null
  /* the columns are plain text; a value an older build wrote that this one
     no longer knows reads as skipped rather than breaking the page */
  const answers = onboardingAnswers.safeParse(row).data ?? EMPTY_ONBOARDING_ANSWERS
  return { ...answers, completedAt: row.completedAt }
}

export async function saveOnboardingProfile(userId: string, answers: OnboardingAnswers): Promise<OnboardingProfile> {
  const row = { userId, role: answers.role, intent: answers.intent, completedAt: Date.now() }
  await db
    .insert(onboardingProfiles)
    .values(row)
    .onConflictDoUpdate({
      target: onboardingProfiles.userId,
      set: { role: row.role, intent: row.intent, completedAt: row.completedAt },
    })
  return { ...answers, completedAt: row.completedAt }
}
