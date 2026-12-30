import { useEffect, useEffectEvent, useState } from 'react'
import type { DeviceFlow } from '../../../shared/api/modelAccounts'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { SIGN_IN_POLL_MS, useBrowserSignIn, useSignInPoll } from './useBrowserSignIn'
import type { AccountsPage } from './useModelAccounts'

/** Signing in to ChatGPT: in the browser when the server can catch the way back, else with a code typed at OpenAI. */
export function useChatgptSignIn(page: AccountsPage) {
  const t = useT()
  const browser = useBrowserSignIn(
    page,
    'chatgpt',
    (redirect) => api.connectChatgpt(redirect),
    () => posthog.capture('chatgpt_connected'),
  )
  const [device, setDevice] = useState<DeviceFlow | null>(null)
  const pending = device?.status === 'pending'
  useSignInPoll('chatgpt', pending, (next) => {
    setDevice(null)
    page.settle(next)
  })

  const refused = useEffectEvent((reason: string | undefined) => {
    setDevice(null)
    page.failAt('chatgpt', reason || t('models.signInIncomplete'))
  })
  /* Poll the device flow for failures that leave the account list unchanged. */
  useEffect(() => {
    if (!pending) return
    let cancelled = false
    const id = window.setInterval(() => {
      api.deviceAuthStatus().then(
        (flow) => {
          if (!cancelled && 'userCode' in flow && flow.status === 'error') refused(flow.error)
        },
        () => {},
      )
    }, SIGN_IN_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [pending])

  function cancelDevice() {
    setDevice(null)
    api.cancelDeviceAuth().catch(() => {})
  }

  return {
    browser,
    device,
    active: !!device || browser.active,
    start: () =>
      page.attempt('chatgpt', async () => {
        const { url, catching } = await api.chatgptAuthorize()
        if (catching) browser.open(url, true)
        else setDevice(await api.startDeviceAuth())
        posthog.capture('chatgpt_connect_started', { flow: catching ? 'loopback' : 'device' })
      }),
    /** Pasting the redirect still works when device authorization is disabled. */
    useBrowser: () =>
      page.attempt('chatgpt', async () => {
        const { url } = await api.chatgptAuthorize()
        cancelDevice()
        browser.open(url, false)
      }),
    cancel() {
      if (device) cancelDevice()
      browser.cancel()
    },
  }
}
