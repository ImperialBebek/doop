import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accessWrite, AccessNotSaved } from '../server/workspaces/accessReads.ts'
import { waitForWrites } from '../server/db/writes/lifecycle.ts'
import { mustSave, NotSaved } from '../server/db/writes/notSaved.ts'

/* A change is stored before it is answered (server/db/writes/notSaved.ts). What the 503 says is in
   routeRejections.test.ts, what an agent's tool call says in sharedToolHandlers.test.ts. */

const refused = new Error('Failed query: insert into "comments" …')

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

it('hands back what the write answered', async () => {
  await expect(mustSave('comments.write', Promise.resolve(['row']))).resolves.toEqual(['row'])
})

it('says the change was not saved, never what the database said, and logs that', async () => {
  const error = await mustSave('comments.write', Promise.reject(refused)).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(NotSaved)
  expect(error).not.toBeInstanceOf(AccessNotSaved)
  expect(error).toMatchObject({
    message: "Couldn't save that change. Try again.",
    code: 'not_saved',
    cause: refused,
  })
  expect(console.error).toHaveBeenCalledWith('[error] comments.write', refused)
})

it('keeps the name and code of a refused access write', async () => {
  const error = await accessWrite(Promise.reject(refused)).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(NotSaved)
  expect(error).toMatchObject({
    name: 'AccessNotSaved',
    message: "Couldn't save that change. Try again.",
    code: 'access_not_saved',
    cause: refused,
  })
})

it('is waited for by a shutdown', async () => {
  let land = () => {}
  const write = mustSave('comments.write', new Promise<void>((resolve) => (land = resolve)))
  const drained = waitForWrites().then(() => 'drained')
  expect(await Promise.race([drained, new Promise((resolve) => setImmediate(resolve, 'waiting'))])).toBe('waiting')
  land()
  await write
  expect(await drained).toBe('drained')
})
