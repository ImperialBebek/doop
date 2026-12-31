import { useEffect, useEffectEvent, useState } from 'react'
import type { ModelAccounts } from '../../../shared/api/modelAccounts'
import { api } from '../../lib/api'
import type { AccountsPage } from './useModelAccounts'

export type SignInKind = 'chatgpt' | 'mistral-sub'

export const SIGN_IN_POLL_MS = 1500

/** While `on`, asks the server whether the sign-in has come back. */
export function useSignInPoll(kind: SignInKind, on: boolean, onSignedIn: (next: ModelAccounts) => void) {
  const signedIn = useEffectEvent(onSignedIn)
  useEffect(() => {
    if (!on) return
    let cancelled = false
    const id = window.setInterval(() => {
      api
        .modelAccounts()
        .then((next) => {
          /* a reconnect waits for the sign-in to come back, not just the row */
          if (cancelled || !next.accounts.some((a) => a.kind === kind && !a.signedOut)) return
          cancelled = true
          signedIn(next)
        })
        .catch(() => {})
    }, SIGN_IN_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [kind, on])
}

/** Signing in on the provider's own page, in another tab. The server picks the way back up itself when it can
 *  (`waiting`); else the person pastes the address they ended on. */
export function useBrowserSignIn(
  page: AccountsPage,
  kind: SignInKind,
  connect: (redirect: string) => Promise<ModelAccounts>,
  onConnected: () => void,
) {
  const [url, setUrl] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [redirect, setRedirect] = useState('')
  function reset() {
    setUrl('')
    setWaiting(false)
    setRedirect('')
  }
  useSignInPoll(kind, waiting, (next) => {
    reset()
    page.settle(next)
  })
  return {
    url,
    waiting,
    redirect,
    setRedirect,
    active: waiting || !!url,
    open(address: string, catching: boolean) {
      setUrl(address)
      setWaiting(catching)
      window.open(address, '_blank', 'noopener')
    },
    pasteInstead: () => setWaiting(false),
    finish: () =>
      page.act(
        kind,
        () => connect(redirect),
        () => {
          reset()
          onConnected()
        },
      ),
    cancel: () => {
      page.clearError()
      reset()
    },
  }
}

export type BrowserSignIn = ReturnType<typeof useBrowserSignIn>
