// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

class FakeSocket {
  static OPEN = 1
  static last: FakeSocket
  readyState = 1
  sent: Record<string, unknown>[] = []
  onopen?: () => void
  onclose?: (event: { code: number }) => void
  constructor() {
    FakeSocket.last = this
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }
  close() {}
}
vi.stubGlobal('WebSocket', FakeSocket)

const { connect, disconnect } = await import('../src/lib/ws')
const { useStore } = await import('../src/lib/store')

afterEach(() => {
  disconnect()
  useStore.getState().setSignInRequired(false)
  vi.restoreAllMocks()
})

function refused(guest: boolean) {
  history.replaceState(null, '', '/c/c1?page=p2')
  const replace = vi.spyOn(location, 'replace').mockImplementation(() => {})
  connect('c1', guest)
  FakeSocket.last.onopen?.()
  FakeSocket.last.onclose?.({ code: 4401 })
  return { join: FakeSocket.last.sent[0], replace }
}

it('sends a signed-in page whose session is gone to sign in, and back to its canvas after', () => {
  const { join, replace } = refused(false)
  expect(join).toMatchObject({ type: 'join', signedIn: true })
  expect(replace).toHaveBeenCalledExactlyOnceWith('/auth?redirect_to=%2Fc%2Fc1%3Fpage%3Dp2')
})

it('shows a refused guest the sign-in form where they are', () => {
  const { join, replace } = refused(true)
  expect(join).toMatchObject({ type: 'join', signedIn: false })
  expect(replace).not.toHaveBeenCalled()
  expect(useStore.getState().signInRequired).toBe(true)
})
