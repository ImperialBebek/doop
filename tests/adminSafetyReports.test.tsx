// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SafetyReport } from '../shared/contentSafety'
import { Admin } from '../src/pages/Admin'

const adminApi = vi.hoisted(() => ({
  canvases: vi.fn(),
  stats: vi.fn(),
  users: vi.fn(),
  safetyReports: vi.fn(),
  resolveSafetyReport: vi.fn(),
  impersonate: vi.fn(),
  ban: vi.fn(),
}))
vi.mock('../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/api')>()),
  adminApi,
}))
vi.mock('../src/lib/navigate', () => ({ navigate: (to: string) => history.replaceState(null, '', to) }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/components/AppRail', () => ({
  AppRail: ({ children }: { children?: ReactNode }) => <aside>{children}</aside>,
  RailFooter: () => null,
  railLayout: '',
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const report: SafetyReport = {
  id: 'report-one',
  canvasId: 'board',
  canvasOwnerId: 'owner',
  subjectId: 'author',
  kind: 'comment',
  targetId: 'comment-one',
  createdAt: 1,
  reason: 'Spam or scams',
  details: '<img src="unsafe"> as text only',
}
const users = [
  { id: 'author', name: 'Author', email: 'author@example.test', role: 'user' },
  { id: 'owner', name: 'Owner', email: 'owner@example.test', role: 'user' },
  { id: 'admin', name: 'Admin', email: 'admin@example.test', role: 'admin' },
]
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  adminApi.canvases.mockResolvedValue({ canvases: [], total: 0 })
  adminApi.users.mockResolvedValue(users)
  adminApi.stats.mockResolvedValue({ canvases: 0, users: users.length, frames: 0, agentFeedback: 0 })
  adminApi.safetyReports.mockResolvedValue([report])
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  history.replaceState(null, '', '/')
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

async function click(label: string, scope: ParentNode = container) {
  const button = [...scope.querySelectorAll('button')].find((el) => el.textContent?.trim() === label)
  if (!button) throw new Error(`Missing button ${label}`)
  await act(async () => button.click())
}

async function openQueue() {
  await act(async () => root.render(<Admin />))
  expect(adminApi.safetyReports).not.toHaveBeenCalled()
  await click('Safety reports')
  await act(async () => root.render(<Admin />))
}

it('keeps reporter input inert and confirms a ban of the server-identified author, never the owner', async () => {
  adminApi.ban.mockResolvedValue({})
  await openQueue()
  const row = container.querySelector('li')!
  expect(row.textContent).toContain(report.details)
  expect(row.querySelector('img')).toBeNull()
  expect(row.textContent).toContain('comment-one')
  expect(row.textContent).toContain('report-one')
  await click('Ban', row)
  const dialog = document.querySelector('[role="alertdialog"]')!
  expect(dialog.textContent).toContain('author@example.test')
  expect(adminApi.ban).not.toHaveBeenCalled()
  await click('Ban', dialog)
  expect(adminApi.ban).toHaveBeenCalledWith('author')
  expect(row.textContent).toContain('banned')
  expect(adminApi.resolveSafetyReport).not.toHaveBeenCalled()
})

it('opens a report outside the recent canvas list through the existing owner session', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  adminApi.impersonate.mockResolvedValue({})
  adminApi.safetyReports.mockResolvedValueOnce([{ ...report, threadId: 'root' }])
  await openQueue()
  await click('Open canvas as Owner')
  expect(adminApi.impersonate).toHaveBeenCalledWith('owner')
  expect(assign).toHaveBeenCalledWith('/c/board?comment=root')
})

it('stays on the queue and says so when an account switch or a ban fails', async () => {
  adminApi.impersonate.mockRejectedValue(new Error('Offline'))
  adminApi.ban.mockRejectedValue(new Error('Offline'))
  await openQueue()
  await click('Open canvas as Owner')
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not switch accounts')
  await click('Ban', container.querySelector('li')!)
  await click('Ban', document.querySelector('[role="alertdialog"]')!)
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not update the account')
  expect(container.querySelector('li')?.textContent).not.toContain('banned')
})

it('does not attribute frame or AI reports to the owner or expose an admin ban', async () => {
  adminApi.safetyReports.mockResolvedValue([
    { ...report, kind: 'frame', targetId: 'f', subjectId: null, canvasOwnerId: 'admin' },
    { ...report, kind: 'task', id: 'task-report', targetId: 'task-one', subjectId: null },
    { ...report, kind: 'user', id: 'admin-report', targetId: 'admin', subjectId: 'admin' },
    { ...report, kind: 'user', id: 'deleted-user-report', targetId: null, subjectId: null },
  ])
  await openQueue()
  expect(container.querySelector('li a')?.getAttribute('href')).toBe('/c/board?frame=f')
  expect(container.textContent).toContain('task-one')
  expect(container.textContent).toContain('admin@example.test')
  expect(container.textContent).toContain('Account deleted')
  expect([...container.querySelectorAll('li button')].some((el) => el.textContent === 'Ban')).toBe(false)
})

it('retries loading, keeps a failed resolution pending and refreshes only after confirmation and success', async () => {
  adminApi.safetyReports.mockRejectedValueOnce(new Error('Offline'))
  adminApi.resolveSafetyReport.mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ ok: true })
  await openQueue()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not load')
  await click('Try again')
  await click('Resolve report')
  await click('Cancel', document.querySelector('[role="alertdialog"]')!)
  expect(adminApi.resolveSafetyReport).not.toHaveBeenCalled()
  await click('Resolve report')
  await click('Resolve report', document.querySelector('[role="alertdialog"]')!)
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not resolve')
  expect(container.textContent).toContain('comment-one')
  adminApi.safetyReports.mockResolvedValueOnce([])
  await click('Resolve report')
  await click('Resolve report', document.querySelector('[role="alertdialog"]')!)
  expect(adminApi.resolveSafetyReport).toHaveBeenLastCalledWith('report-one')
  expect(container.textContent).toContain('No pending reports.')
  expect(container.textContent).not.toContain('comment-one')
})

it('loads later reports without dropping the first page', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ ...report, id: 'row-' + i }))
  adminApi.safetyReports.mockResolvedValueOnce(rows).mockResolvedValueOnce([{ ...report, reason: 'Later' }])
  await openQueue()
  await click('Load more reports')
  expect(adminApi.safetyReports).toHaveBeenLastCalledWith('1.row-49')
  expect(container.querySelectorAll('li')).toHaveLength(51)
  expect(container.textContent).toContain('Later')
  expect(container.textContent).not.toContain('Load more reports')
})

it('keeps a newly reported account identifiable when it is missing from the loaded users', async () => {
  await openQueue()
  adminApi.safetyReports.mockResolvedValue([{ ...report, subjectId: 'new-account' }])
  await click('Refresh')
  const row = container.querySelector('li')!
  expect(row.textContent).toContain('new-account')
  expect(row.textContent).not.toContain('Ban')
})
