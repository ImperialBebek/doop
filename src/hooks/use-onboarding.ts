import { createElement, useEffect, useState, type ReactElement } from 'react'
import { api } from '../lib/api'
import { useMe } from '../lib/me'
import { OnboardingSurvey } from '../components/OnboardingSurvey'
import type { OnboardingAnswers } from '../../shared/onboarding'

/* Other prompts must wait until we know whether onboarding will open. */
export function useOnboardingAsk(userId: string | undefined): { survey: ReactElement | null; pending: boolean } {
  const me = useMe(userId)
  const [state, setState] = useState<'unknown' | 'asking' | 'done'>('unknown')
  const ask = !!me && !me.impersonating
  useEffect(() => {
    if (!ask) return
    let live = true
    api
      .onboarding()
      .then(({ profile }) => live && setState(profile ? 'done' : 'asking'))
      .catch((error: unknown) => {
        console.error(error)
        /* not asked this visit: settle, so nothing waits on it forever */
        if (live) setState('done')
      })
    return () => {
      live = false
    }
  }, [ask])

  async function finish(answers: OnboardingAnswers) {
    await api.saveOnboarding(answers)
    setState('done')
  }

  return {
    survey:
      ask && state === 'asking'
        ? createElement(OnboardingSurvey, { onDone: finish, onDismiss: () => setState('done') })
        : null,
    pending: !!userId && (!me || (ask && state === 'unknown')),
  }
}
