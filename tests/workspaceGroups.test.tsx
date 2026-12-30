// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { UserGroup } from '../shared/folders'
import type { WorkspaceDetail } from '../shared/types'

const mocks = vi.hoisted(() => ({ call: vi.fn(), createGroup: vi.fn(), addGroupMember: vi.fn() }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/api', () => ({
  call: mocks.call,
  api: { createGroup: mocks.createGroup, addGroupMember: mocks.addGroupMember },
  errorMessage: (_: unknown, fallback: string) => fallback,
}))
import { WorkspaceGroups } from '../src/components/WorkspaceGroups'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* what the server holds: a write changes it, and the screen shows it by reading it again */
let groups: Pick<UserGroup, 'id' | 'name' | 'memberIds'>[]
const people = [
  { userId: 'ada', name: 'Ada', email: 'ada@example.com' },
  { userId: 'grace', name: 'Grace', email: 'grace@example.com' },
]
const ws = { id: 'ws1', name: 'Acme', role: 'owner', members: people } as unknown as WorkspaceDetail

let host: HTMLDivElement
let root: Root
const toast = vi.fn()
const render = () => act(async () => root.render(withQueries(<WorkspaceGroups ws={ws} onToast={toast} />)))

const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find(
    (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
  )
  if (!found) throw new Error(`no button "${label}"`)
  return found
}
const click = (label: string) => act(async () => button(label).click())
const type = (field: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })

beforeEach(() => {
  groups = [{ id: 'g1', name: 'Design', memberIds: [] }]
  for (const fn of [...Object.values(mocks), toast]) fn.mockReset()
  mocks.call.mockImplementation(async () => ({ groups: structuredClone(groups) }))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('says that the groups could not be loaded, not that there are none, and Retry loads them', async () => {
  mocks.call.mockRejectedValueOnce(new Error('offline'))
  await render()
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Could not load the groups.')
  expect(host.textContent).not.toContain('No groups yet')

  await click('Retry')
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(host.textContent).toContain('Design')
})

it('shows a new group once the list was read again, and empties the field', async () => {
  mocks.createGroup.mockImplementation(async (_: string, name: string) => {
    groups.push({ id: 'g2', name, memberIds: [] })
  })
  await render()
  const field = host.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!
  await type(field, ' Marketing ')
  await click('Create group')
  expect(mocks.createGroup).toHaveBeenCalledWith('ws1', 'Marketing')
  expect(host.textContent).toContain('Marketing')
  expect(field.value).toBe('')
})

it('keeps the name in the field when the group could not be made', async () => {
  mocks.createGroup.mockRejectedValue(new Error('no'))
  await render()
  const field = host.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!
  await type(field, 'Marketing')
  await click('Create group')
  expect(toast).toHaveBeenCalledWith('Could not change the group.')
  expect(field.value).toBe('Marketing')
  expect(field.disabled).toBe(false)
})

it('when adding people stops half way, leaves only those not added yet to add', async () => {
  mocks.addGroupMember.mockImplementationOnce(async () => void groups[0]!.memberIds.push('ada'))
  mocks.addGroupMember.mockRejectedValueOnce(new Error('no'))
  await render()
  await click('Add members to Design')
  for (const box of document.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
    await act(async () => box.click())
  await click('Add 2 people')

  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('Could not change the group.')
  expect(dialog.querySelectorAll('input[type=checkbox]')).toHaveLength(1)
  await click('Add 1 person')
  expect(mocks.addGroupMember).toHaveBeenLastCalledWith('ws1', 'g1', 'grace')
  expect(document.querySelector('[role=dialog]')).toBeNull()
})
