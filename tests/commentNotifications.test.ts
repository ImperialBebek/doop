vi.mock('../server/workspaces/userBlocks.ts', () => ({
  blockedRecipients: mocks.blockedRecipients,
  blockedAuthors: mocks.blockedAuthors,
}))
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { storedComments } from './support/persistStandIn.ts'
import type { Canvas, Frame } from '../shared/types.ts'

/* The notifier sits on the canvas event bus behind the real action layer, so
   these tests post real comments and only stub what leaves the process:
   persistence, the SMTP mailer, the recipient lookup and workspace rolls. */
const mocks = vi.hoisted(() => ({
  sendMail: vi.fn(async (_mail: { to: string; subject: string; text: string }) => {}),
  mailable: vi.fn(async (ids: string[]) => ids.map((id) => ({ id, name: id, email: `${id}@example.com` }))),
  workspaceMembers: vi.fn((_id: string): string[] => []),
  blockedRecipients: vi.fn(async (_senderId: string, _ids: string[]) => new Set<string>()),
  blockedAuthors: vi.fn(async (_recipientId: string) => new Set<string>()),
}))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
/* the clock is the test's own, which would stop the worker after every test */
vi.mock('../server/canvas/frames/frameThread.ts', async (original) =>
  (await import('./support/frameJobsHere.ts')).frameJobsHere(await original()),
)
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))
vi.mock('../server/ops/mailer.ts', () => ({ mailerConfigured: true, sendMail: mocks.sendMail }))
vi.mock('../server/accounts/notificationPrefs.ts', () => ({ mailableForComments: mocks.mailable }))
vi.mock('../server/workspaces/workspaces.ts', () => ({
  getWorkspace: (id: string) => ({ id, approvals: 'editors' }),
  linkSharingAllowed: () => true,
}))
vi.mock('../server/workspaces/workspaceMembers.ts', () => ({
  workspaceMemberIds: async (id: string) => mocks.workspaceMembers(id),
}))

/* what the access gate reads from the database: the workspace mock's members, and the canvas as
   the test holds it (the store's getCanvas, spied below) */
vi.mock('../server/workspaces/accessReads.ts', () => {
  const person = (userId: string) => ({
    userId,
    workspaces: new Map(mocks.workspaceMembers('ws1').includes(userId) ? [['ws1', 'member' as const]] : []),
    folders: new Map(),
    grants: new Map(),
  })
  const canvas = async (id: string) => {
    const { store } = await import('../server/canvas/store.ts')
    const held = store.getCanvas(id)
    if (!held) return undefined
    return {
      id,
      ownerId: held.ownerId,
      linkAccess: held.linkAccess ?? 'none',
      workspaceId: held.workspaceId,
      folderId: held.folderId,
      invites: new Map((held.memberIds ?? []).map((member) => [member, 'edit'])),
      linkSharing: 'allowed',
      approvals: 'editors',
    }
  }
  return {
    personAccess: async (userId: string) => person(userId),
    accessOn: async (userId: string, id: string) => [person(userId), await canvas(id)],
    readPeopleAccess: async (ids: string[]) => new Map(ids.map((id) => [id, person(id)])),
    readCanvasesAccess: async (ids: string[]) =>
      new Map((await Promise.all(ids.map(async (id) => [id, await canvas(id)] as const))).filter(([, a]) => a)),
  }
})

const actions = await import('../server/canvas/actions.ts')
const events = await import('../server/canvas/events.ts')
const notify = await import('../server/canvas/commentNotifications.ts')
const { store } = await import('../server/canvas/store.ts')

const CANVAS: Canvas = {
  id: 'c1',
  name: 'Landing',
  ownerId: 'alice',
  memberIds: ['bob'],
  workspaceId: 'ws1',
  linkAccess: 'edit', // dave, below, comes in through the share link
  createdAt: 0,
  updatedAt: 0,
  frames: [],
}
const FRAME: Frame = {
  id: 'f1',
  canvasId: CANVAS.id,
  name: 'Hero',
  html: '<h1>Hi</h1><p/>',
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}

const PAGES = [{ id: 'p1', name: 'Page 1' }]

let unsubscribe = () => {}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  /* the canvas's maker is a member too: inside a workspace, that is what lets them in */
  mocks.workspaceMembers.mockReturnValue(['alice', 'carol'])
  actions.wire(
    () => {},
    () => {},
  )
  storedComments.length = 0
  vi.spyOn(store, 'getFrame').mockImplementation((id) => (id === FRAME.id ? FRAME : undefined))
  /* a comment stamps its element's id into the frame: apply it to the fixture */
  vi.spyOn(store, 'keepFrame').mockImplementation((frame, fields, { html = frame.html } = {}) =>
    Object.assign(frame, fields, { html }),
  )
  const canvas = { ...CANVAS, pages: PAGES }
  vi.spyOn(store, 'getCanvas').mockImplementation((id) => (id === CANVAS.id ? canvas : undefined))
  vi.spyOn(store, 'canvasIfLoaded').mockImplementation((id) => store.getCanvas(id))
  /* an open answers the canvas as the test holds it (getCanvas, re-spied by some tests) */
  vi.spyOn(store, 'open').mockImplementation(async (id) => store.getCanvas(id))
  unsubscribe = events.onCanvasEvent(notify.onCanvasEvent)
})

afterEach(async () => {
  unsubscribe()
  /* drain anything a test left in the window so it cannot leak into the next */
  await vi.advanceTimersByTimeAsync(notify.COALESCE_MS)
  vi.useRealTimers()
})

async function comment(text: string, from = 'alice', userId = from) {
  return (await actions.addElementComment(FRAME.id, { selector: 'h1', snippet: '<h1/>', text }, from, userId))!
}

async function deliver() {
  await vi.advanceTimersByTimeAsync(notify.COALESCE_MS)
}

const sentTo = () => mocks.sendMail.mock.calls.map(([m]) => m.to).sort()

describe('who is told', () => {
  it('emails the invited and workspace members, never the author', async () => {
    await comment('Too small', 'alice')
    await deliver()
    expect(sentTo()).toEqual(['bob@example.com', 'carol@example.com'])
  })

  it('tells a share-link visitor about replies to their thread, and not the replier', async () => {
    const root = await comment('Can this be bigger?', 'dave')
    mocks.sendMail.mockClear()
    await deliver()
    mocks.sendMail.mockClear()
    await actions.replyToComment(root.id, 'Sure', 'alice', 'alice')
    await deliver()
    expect(sentTo()).toEqual(['bob@example.com', 'carol@example.com', 'dave@example.com'])
  })

  it("sends an agent's reply to the account that ran it", async () => {
    const root = await comment('Make it pop', 'dave')
    await deliver()
    mocks.sendMail.mockClear()
    /* MCP attributes an agent reply to the connecting user — alice here */
    await actions.replyToComment(root.id, 'Done — bumped the heading', 'Doop', 'alice', 'agent')
    await deliver()
    expect(sentTo()).toContain('alice@example.com')
    expect(sentTo()).toContain('dave@example.com')
  })

  it('sends nothing when the recipient opted out, was banned, or is gone', async () => {
    mocks.workspaceMembers.mockReturnValue([]) // bob is the only recipient left
    mocks.mailable.mockResolvedValueOnce([])
    await comment('Hello', 'alice')
    await deliver()
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })

  it('sends nothing to someone who lost access inside the window', async () => {
    const root = await comment('Can this be bigger?', 'dave') // a share-link visitor
    await deliver()
    mocks.sendMail.mockClear()
    await actions.replyToComment(root.id, 'Sure', 'alice', 'alice')
    /* before the batch sends: bob is removed, carol's workspace membership
       ends, and the share link dave came in through is turned off */
    vi.spyOn(store, 'getCanvas').mockReturnValue({ ...CANVAS, memberIds: [], linkAccess: 'none' })
    mocks.workspaceMembers.mockReturnValue([])
    await deliver()
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })

  it('sends nothing when the canvas was deleted inside the window', async () => {
    await comment('Hello', 'alice')
    vi.spyOn(store, 'getCanvas').mockReturnValue(undefined)
    await deliver()
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })
})

describe('coalescing', () => {
  it('bundles a burst from one person into one email per recipient', async () => {
    await comment('One', 'alice')
    await comment('Two', 'alice')
    await comment('Three', 'alice')
    expect(notify.pendingBatches()).toBe(2)
    await deliver()
    expect(mocks.sendMail).toHaveBeenCalledTimes(2)
    const toBob = mocks.sendMail.mock.calls.map(([m]) => m).find((m) => m.to === 'bob@example.com')!
    expect(toBob.subject).toBe('alice left 3 comments on “Landing”')
    expect(toBob.text).toContain('“One”')
    expect(toBob.text).toContain('“Three”')
    expect(notify.pendingBatches()).toBe(0)
  })

  it('counts several authors as "new comments"', async () => {
    await comment('One', 'alice')
    await comment('Two', 'dave')
    await deliver()
    const toBob = mocks.sendMail.mock.calls.map(([m]) => m).find((m) => m.to === 'bob@example.com')!
    expect(toBob.subject).toBe('2 new comments on “Landing”')
  })

  it('waits the full window before sending', async () => {
    await comment('One', 'alice')
    await vi.advanceTimersByTimeAsync(notify.COALESCE_MS - 1000)
    expect(mocks.sendMail).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.sendMail).toHaveBeenCalled()
  })
})

describe('the email itself', () => {
  const person = { id: 'bob', name: 'Bob', email: 'bob@example.com' }

  it('says "the canvas" for a comment pinned to the canvas and links to its page', async () => {
    const root = (await actions.addCanvasComment(
      CANVAS.id,
      { pageId: 'p1', x: 10, y: 20, text: 'Gap here' },
      'alice',
      'alice',
    ))!
    await deliver()
    const toBob = mocks.sendMail.mock.calls.map(([m]) => m).find((m) => m.to === 'bob@example.com')!
    expect(toBob.subject).toBe('alice commented on “Landing”')
    expect(toBob.text).toContain('alice commented on the canvas:')
    expect(toBob.text).toContain(`/c/c1?page=p1&comment=${root.id}`)
    expect(toBob.text).not.toContain('frame=')
  })

  it('names the author and frame, quotes the text, and deep-links the thread', async () => {
    const root = await comment('Too small', 'alice')
    const mail = notify.digest(person, CANVAS, [{ comment: root, frameName: FRAME.name, actorKind: 'user' }])
    expect(mail.to).toBe('bob@example.com')
    expect(mail.subject).toBe('alice commented on “Landing”')
    expect(mail.text).toContain('Hi Bob,')
    expect(mail.text).toContain('alice commented on “Hero”:')
    expect(mail.text).toContain('“Too small”')
    expect(mail.text).toContain(`/c/c1?frame=f1&comment=${root.id}`)
    expect(mail.text).toContain('/settings?pane=account')
  })

  it('links a reply to its root, since only roots have pins', async () => {
    const root = await comment('Too small', 'dave')
    const reply = (await actions.replyToComment(root.id, 'Agreed', 'alice', 'alice'))!
    const mail = notify.digest(person, CANVAS, [{ comment: reply, frameName: FRAME.name, actorKind: 'user' }])
    expect(mail.subject).toBe('alice replied on “Landing”')
    expect(mail.text).toContain('alice replied in “Hero”:')
    expect(mail.text).toContain(`&comment=${root.id}`)
    expect(mail.text).not.toContain(`&comment=${reply.id}`)
  })

  it('trims very long comments', async () => {
    const root = await comment('x'.repeat(2000), 'alice')
    const mail = notify.digest(person, CANVAS, [{ comment: root, frameName: FRAME.name, actorKind: 'user' }])
    expect(mail.text).toContain('x'.repeat(597) + '…')
    expect(mail.text).not.toContain('x'.repeat(598))
  })
})

describe('@mentions', () => {
  const mails = () => mocks.sendMail.mock.calls.map(([m]) => m)
  const tagged = (ids: string[], text: string) => ({ ids, roleText: text })

  async function mention(text: string, ids: string[], from = 'alice') {
    return (await actions.addElementComment(
      FRAME.id,
      { selector: 'h1', snippet: '<h1/>', text, mentions: tagged(ids, text) },
      from,
      from,
    ))!
  }

  it('uses the corrected text in pending mail without repeating a mention or creating a second digest', async () => {
    const root = await mention('@bob 24px', ['bob'])
    await vi.advanceTimersByTimeAsync(0)
    expect(sentTo()).toEqual(['bob@example.com'])
    await actions.moveComment(root.id, { pageId: 'p1', x: 1, y: 1 }, 'alice')
    const people = [{ id: 'bob', name: 'bob' }]
    const edited = await actions.editComment(root, '@bob 42px', undefined, people)
    expect(edited).toMatchObject({ text: '@bob 42px' })
    await deliver()
    expect(sentTo()).toEqual(['bob@example.com', 'carol@example.com'])
    expect(mails()[1]?.text).toContain('@bob 42px')
    expect(mails()[1]?.text).not.toContain('24px')
    if (typeof edited === 'string') throw Error(edited)
    await actions.editComment(edited, '@bob 48px', edited.editedAt, people)
    await deliver()
    expect(mails()).toHaveLength(2)
  })

  it('removes only blocked authors from both direct and already queued mail', async () => {
    mocks.blockedRecipients.mockResolvedValueOnce(new Set(['bob']))
    await mention('@bob no notification', ['bob'])
    await vi.advanceTimersByTimeAsync(0)
    expect(sentTo()).toEqual([])
    await comment('Also hidden', 'alice')
    await comment('Still visible', 'carol')
    mocks.blockedAuthors.mockImplementation(async (id) => new Set(id === 'bob' ? ['alice'] : []))
    try {
      await deliver()
      const bob = mails().find((m) => m.to === 'bob@example.com')
      expect(bob?.text).toContain('Still visible')
      expect(bob?.text).not.toContain('Also hidden')
    } finally {
      mocks.blockedAuthors.mockImplementation(async () => new Set<string>())
    }
  })

  it('emails a mentioned person at once, and leaves them out of the digest', async () => {
    const root = await mention('@bob can you check the spacing?', ['bob'])
    await vi.advanceTimersByTimeAsync(0)
    expect(mails().map((m) => m.to)).toEqual(['bob@example.com'])
    const [sent] = mails()
    expect(sent!.subject).toBe('alice mentioned you on “Landing”')
    expect(sent!.text).toContain('alice mentioned you in “Hero”:')
    expect(sent!.text).toContain(`/c/c1?frame=f1&comment=${root.id}`)
    mocks.sendMail.mockClear()
    await deliver()
    expect(sentTo()).toEqual(['carol@example.com'])
  })

  it('writes to nobody else when the person mentioned turned emails off', async () => {
    /* the name was read against everyone, so it is bob's mention even if
       bob is not mailable: nobody with a shorter name gets it instead */
    mocks.mailable.mockImplementation(async (ids: string[]) =>
      ids.filter((id) => id !== 'bob').map((id) => ({ id, name: id, email: `${id}@example.com` })),
    )
    await mention('@bob ok?', ['bob'])
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.sendMail).not.toHaveBeenCalled()
    await deliver()
    expect(sentTo()).toEqual(['carol@example.com'])
    mocks.mailable.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ id, name: id, email: `${id}@example.com` })),
    )
  })

  it('never mails the author about their own mention', async () => {
    await mention('@alice note to self', ['alice'])
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })

  it('never mails someone who cannot open the canvas', async () => {
    vi.spyOn(store, 'getCanvas').mockReturnValue({ ...CANVAS, pages: PAGES, linkAccess: 'none' })
    await mention('@erin look', ['erin'])
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })

  it('reaches someone in the thread who is not a member', async () => {
    const root = await comment('Can this be bigger?', 'dave')
    await deliver()
    mocks.sendMail.mockClear()
    await actions.replyToComment(root.id, 'Done, @dave', 'alice', 'alice', 'user', tagged(['dave'], 'Done, @dave'))
    await vi.advanceTimersByTimeAsync(0)
    expect(sentTo()).toEqual(['dave@example.com'])
  })

  it('lets an agent tag the person whose account ran it', async () => {
    const root = await comment('Make it pop', 'dave')
    await deliver()
    mocks.sendMail.mockClear()
    await actions.replyToComment(root.id, 'Done. @alice', 'Doop', 'alice', 'agent', tagged(['alice'], 'Done. @alice'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mails().find((m) => m.to === 'alice@example.com')?.subject).toBe('Doop mentioned you on “Landing”')
  })

  it('queues the digest at once, so a reply never lands before its parent', async () => {
    await mention('@bob first', ['bob'])
    await comment('second', 'alice')
    await deliver()
    const toCarol = mails().find((m) => m.to === 'carol@example.com')!
    expect(toCarol.text.indexOf('first')).toBeLessThan(toCarol.text.indexOf('second'))
  })
})

describe('recipientsFor', () => {
  it('is empty when nobody but the author is attached to the canvas', async () => {
    mocks.workspaceMembers.mockReturnValue([])
    const lonely: Canvas = { ...CANVAS, memberIds: [], workspaceId: undefined }
    const root = await comment('Note to self', 'alice')
    expect(await notify.recipientsFor(lonely, root, 'user')).toEqual([])
  })

  it('leaves out the workspace a folder hides the canvas from, whatever its share link', async () => {
    /* a folder no workspace member is given: it stands in for a private one, which
       admits nobody here (the workspace mock has no admins, nor any grants) */
    const hidden: Canvas = { ...CANVAS, folderId: 'board', linkAccess: 'view' }
    vi.spyOn(store, 'getCanvas').mockReturnValue({ ...hidden, pages: PAGES })
    const root = await comment('The numbers', 'dave') // a share-link visitor
    /* bob is invited to the canvas itself; alice and carol only reach it through its workspace */
    expect(await notify.recipientsFor(hidden, root, 'user')).toEqual(['bob'])
    /* the visitor still hears of replies to their thread while the link lets them in */
    expect(await notify.recipientsFor(hidden, root, 'agent')).toEqual(['bob', 'dave'])
  })
})
