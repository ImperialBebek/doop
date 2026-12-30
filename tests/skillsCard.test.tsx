// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ listSkills: vi.fn(), createSkill: vi.fn() }))
vi.mock('../src/lib/api', () => ({
  api: { createSkill: mocks.createSkill },
  call: mocks.listSkills,
  errorMessage: () => 'failed',
}))
import { Skills } from '../src/components/Skills'
import { MAX_SKILLS, type Skill } from '../shared/skills'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const skill = (i: number): Skill => ({
  handle: `skill-${i}`,
  description: `Skill ${i}`,
  body: 'x'.repeat(20),
  createdAt: i,
  updatedAt: i,
})

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  /* the composer's "New skill" lands here */
  history.replaceState(null, '', '/w/ws1?pane=agents&skill=new')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const handleField = () => document.querySelector<HTMLInputElement>('input[placeholder="/brand-check"]')
const typeInto = (field: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)!
const formOpen = () => document.body.textContent?.includes('Handle') ?? false

it('opens the create form from ?skill=new once the list shows there is room', async () => {
  let answer: (list: Skill[]) => void = () => {}
  mocks.listSkills.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  await act(async () => root.render(withQueries(<Skills workspaceId="ws1" />)))
  /* not before the list is known */
  expect(formOpen()).toBe(false)
  await act(async () => answer([skill(1)]))
  expect(formOpen()).toBe(true)
  /* opened once: a reload or Back does not open it again */
  expect(location.search).toBe('?pane=agents')
})

it('keeps the form shut on a full scope and says why', async () => {
  mocks.listSkills.mockResolvedValue(Array.from({ length: MAX_SKILLS }, (_, i) => skill(i)))
  await act(async () => root.render(withQueries(<Skills workspaceId="ws1" />)))
  expect(formOpen()).toBe(false)
  expect(host.textContent).toContain(`There is room for ${MAX_SKILLS} skills`)
})

it('keeps a typed "/" in the handle and adds one when it is left out', async () => {
  mocks.listSkills.mockResolvedValue([])
  await act(async () => root.render(withQueries(<Skills workspaceId="ws1" />)))
  const field = handleField()!
  const type = (value: string) => typeInto(field, value)
  type('/')
  expect(field.value).toBe('/')
  type('/Brand check')
  expect(field.value).toBe('/brandcheck')
  type('')
  type('brand-check')
  expect(field.value).toBe('/brand-check')
})

it('says a list that could not be loaded is that, not an empty one', async () => {
  mocks.listSkills.mockRejectedValue(new Error('offline'))
  await act(async () => root.render(withQueries(<Skills workspaceId="ws1" />)))
  expect(host.querySelector('[role=alert]')?.textContent).toContain('failed')
  expect(host.textContent).not.toContain('No skills yet')
})

it('adds nothing to a list that could not be loaded, until it is', async () => {
  mocks.listSkills.mockRejectedValueOnce(new Error('offline'))
  mocks.listSkills.mockResolvedValue([skill(1)])
  await act(async () => root.render(withQueries(<Skills workspaceId="ws1" />)))
  expect(formOpen()).toBe(false)
  expect(button('New skill').disabled).toBe(true)
  await act(async () => button('Retry').click())
  expect(formOpen()).toBe(true)
})

it('keeps what was typed when saving fails and the list cannot be read again either', async () => {
  mocks.listSkills.mockResolvedValueOnce([])
  mocks.listSkills.mockRejectedValue(new Error('offline'))
  mocks.createSkill.mockRejectedValue(new Error('offline'))
  await act(async () => root.render(withQueries(<Skills workspaceId="ws1" />)))
  typeInto(handleField()!, 'brand-check')
  await act(async () =>
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  )
  expect(mocks.createSkill).toHaveBeenCalledOnce()
  expect(handleField()?.value).toBe('/brand-check')
  expect(document.querySelector('form')?.textContent).toContain('failed')
})
