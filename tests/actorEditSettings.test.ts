import { beforeEach, expect, it, vi } from 'vitest'
import type { ConfigureOptions, ConfigureResult, DryRunSettings, HeldEditSettings } from '../actors/actor'
import {
  editSettingsSettled,
  forgetEditSettings,
  noteCanvasSaved,
  noteFontLibraryChanged,
  setSettingsActor,
  wireEditSettings,
  type FontLibrary,
} from '../server/canvas/actor/actorEditSettings'
import { noteActorCanvasOpened } from '../server/canvas/actor/actorCanvases'

/* The settings this server hands a canvas actor for a browser's edit (server/canvas/actor/actorEditSettings.ts),
   with the actors played by the test as `configure` keeps them: sent when an actor canvas opens,
   again only when they change, above the version the actor holds, and never for a canvas not on
   an actor. */

type Held = { version: number; settings: DryRunSettings }
const held = new Map<string, Held>()
const calls: { canvasId: string; settings: DryRunSettings; options: ConfigureOptions }[] = []
const onActors = new Set<string>()
const libraries = new Map<string, FontLibrary>()
let pages = ['page-1']

beforeEach(() => {
  calls.length = 0
  held.clear()
  pages = ['page-1']
  setSettingsActor((canvasId) => ({
    async configure(settings, options): Promise<ConfigureResult> {
      calls.push({ canvasId, settings, options })
      const kept = held.get(canvasId)
      if (kept && kept.version >= options.version) return { version: kept.version, kept: false }
      held.set(canvasId, { version: options.version, settings })
      return { version: options.version, kept: true }
    },
    async editSettingsHeld(): Promise<HeldEditSettings | null> {
      return held.get(canvasId) ?? null
    },
  }))
  wireEditSettings({
    settings: () => ({ leanFrames: true, compactFrames: true, fonts: [], pages }),
    onActor: (canvasId) => onActors.has(canvasId),
    library: (canvasId) => libraries.get(canvasId),
  })
})

/** An actor canvas opens (server/canvas/actor/actorCanvases.ts). */
function open(canvasId: string) {
  onActors.add(canvasId)
  return noteActorCanvasOpened(canvasId)
}

const of = (canvasId: string) => calls.filter((call) => call.canvasId === canvasId)

it('sends the settings when a canvas opens, and again only when they change, one above the version held', async () => {
  await open('c1')
  await editSettingsSettled()
  expect(of('c1').map((call) => call.options)).toEqual([{ version: 1 }])
  await open('c1')
  await editSettingsSettled()
  expect(of('c1')).toHaveLength(1)
  pages = ['page-1', 'page-2']
  libraries.set('c1', { workspaceId: 'w1' })
  noteFontLibraryChanged({ workspaceId: 'w1' })
  await editSettingsSettled()
  expect(of('c1').map((call) => call.options.version)).toEqual([1, 2])
  expect(held.get('c1')?.settings.pages).toEqual(['page-1', 'page-2'])
})

it('sends a font uploaded while an actor canvas was out of memory once it opens again', async () => {
  let loaded = true
  let fonts: DryRunSettings['fonts'] = []
  wireEditSettings({
    settings: () => (loaded ? { leanFrames: true, compactFrames: true, fonts, pages } : undefined),
    onActor: (canvasId) => onActors.has(canvasId),
    library: (canvasId) => (loaded ? libraries.get(canvasId) : undefined),
  })
  libraries.set('c6', { workspaceId: 'w6' })
  await open('c6')
  await editSettingsSettled()
  expect(of('c6')).toHaveLength(1)
  /* it leaves memory; a font is uploaded to its library meanwhile */
  loaded = false
  fonts = [
    {
      id: 'f1',
      family: 'Brand Sans',
      weight: '400',
      style: 'normal',
      format: 'woff2',
      url: '/a/brand.woff2',
      fileName: 'brand.woff2',
      size: 1,
      createdAt: 1,
    },
  ]
  noteFontLibraryChanged({ workspaceId: 'w6' })
  await editSettingsSettled()
  expect(of('c6')).toHaveLength(1)
  /* it opens again: the settings go with the font */
  loaded = true
  await noteActorCanvasOpened('c6')
  await editSettingsSettled()
  expect(of('c6').map((call) => call.options)).toEqual([{ version: 1 }, { version: 2 }])
  expect(held.get('c6')?.settings.fonts).toEqual(fonts)
})

it('sends again above a newer version another process left, and counts only its own as landed', async () => {
  held.set('c4', { version: 7, settings: { leanFrames: true, compactFrames: true, fonts: [], pages: ['x'] } })
  await open('c4')
  await editSettingsSettled()
  /* asked what is held first, then sent above it */
  expect(of('c4').map((call) => call.options.version)).toEqual([8])
  /* someone else sends 9 meanwhile: ours, at 9 too, is not kept, and goes again at 10 */
  held.set('c4', { version: 9, settings: { leanFrames: true, compactFrames: true, fonts: [], pages: ['y'] } })
  pages = ['page-3']
  libraries.set('c4', { ownerId: 'u1' })
  noteFontLibraryChanged({ ownerId: 'u1' })
  await editSettingsSettled()
  await editSettingsSettled()
  expect(of('c4').map((call) => call.options.version)).toEqual([8, 9, 10])
  expect(held.get('c4')).toMatchObject({ version: 10, settings: { pages: ['page-3'] } })
})

it('sends nothing for a canvas not on an actor, nor for another library, nor once it is forgotten', async () => {
  await noteActorCanvasOpened('c2')
  await editSettingsSettled()
  expect(of('c2')).toEqual([])
  await open('c2')
  await editSettingsSettled()
  libraries.set('c2', { workspaceId: 'w2' })
  pages = ['page-7']
  noteFontLibraryChanged({ workspaceId: 'other' })
  noteFontLibraryChanged({ ownerId: 'w2' })
  await editSettingsSettled()
  expect(of('c2')).toHaveLength(1)
  onActors.delete('c2')
  forgetEditSettings('c2')
  noteFontLibraryChanged({ workspaceId: 'w2' })
  await editSettingsSettled()
  expect(of('c2')).toHaveLength(1)
})

it('looks at a saved canvas row only when its pages or workspace moved', async () => {
  await open('c5')
  await editSettingsSettled()
  noteCanvasSaved('c5', 'key-1')
  await editSettingsSettled()
  pages = ['page-1', 'page-5']
  /* a save that moved neither (a rename, a thumbnail) sends nothing, whatever changed elsewhere */
  noteCanvasSaved('c5', 'key-1')
  await editSettingsSettled()
  expect(of('c5')).toHaveLength(1)
  noteCanvasSaved('c5', 'key-2')
  await editSettingsSettled()
  expect(of('c5')).toHaveLength(2)
})

it('retries a send that fails, a refusal as outside the grant too, until it lands', async () => {
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  let fails = 1
  setSettingsActor((canvasId) => ({
    async configure(settings, options): Promise<ConfigureResult> {
      if (fails-- > 0) throw new Error('configure is outside the actor grant')
      calls.push({ canvasId, settings, options })
      return { version: options.version, kept: true }
    },
    editSettingsHeld: async (): Promise<HeldEditSettings | null> => null,
  }))
  await open('c8')
  await editSettingsSettled()
  expect(String(said.mock.calls[0]![0])).toMatch(/retrying/)
  await vi.waitFor(() => expect(of('c8')).toHaveLength(1), { timeout: 3_000 })
  said.mockRestore()
})
