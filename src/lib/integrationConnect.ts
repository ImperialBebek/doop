import { call } from './api'
import { openExternal, receivesDesktopLinks } from './desktop'
import { forgetPendingConnect, rememberPendingConnect } from './desktopConnect'
import { isDesktopShell } from './shell'

/** Where the person went: off to the provider in this window, or to the
 *  system browser while this window stays put. */
export type ConnectDestination = 'provider' | 'browser'

const startConnect = (provider: string, desktop: boolean) =>
  call('POST /api/integrations/:provider/start', { provider, body: { desktop } })

export async function connectIntegration(provider: string, onStarted?: () => void): Promise<ConnectDestination> {
  if (!isDesktopShell()) {
    const { url } = await startConnect(provider, false)
    onStarted?.()
    location.assign(url)
    return 'provider'
  }
  if (!receivesDesktopLinks()) {
    if (!openExternal(`${location.origin}/integrations`)) throw new Error('Could not open your browser.')
    return 'browser'
  }
  if (!rememberPendingConnect(provider)) throw new Error('Could not start connecting from the app.')
  try {
    const { url } = await startConnect(provider, true)
    onStarted?.()
    if (!openExternal(url)) throw new Error('Could not open your browser.')
    return 'browser'
  } catch (error) {
    forgetPendingConnect(provider)
    throw error
  }
}
