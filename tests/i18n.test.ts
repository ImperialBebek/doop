// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { en } from '../src/lib/i18n/en'
import { ptBR } from '../src/lib/i18n/pt-BR'
import { ru } from '../src/lib/i18n/ru'
import { zhCN } from '../src/lib/i18n/zh-CN'
import type { Catalog, MessageKey } from '../src/lib/i18n'

/* the test runtime has no localStorage; the module only needs get and set */
const store = new Map<string, string>()
const storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
}

/* the module caches the language, so every test gets a fresh copy */
type I18nModule = typeof import('../src/lib/i18n')
let i18n: I18nModule

function serverSays(body: unknown, ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok, json: async () => body })),
  )
}

beforeEach(async () => {
  store.clear()
  vi.stubGlobal('localStorage', storage)
  document.documentElement.lang = ''
  vi.resetModules()
  i18n = await import('../src/lib/i18n')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Message = string | { one: string; other: string }

function entries(catalog: Catalog): [string, Message][] {
  return Object.entries(catalog).flatMap(([namespace, messages]) =>
    Object.entries(messages as Record<string, Message>).map(([key, message]): [string, Message] => [
      `${namespace}.${key}`,
      message,
    ]),
  )
}

function placeholders(message: Message): string[] {
  const text = typeof message === 'string' ? message : Object.values(message).join(' ')
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? ''))].sort()
}

describe('catalogs', () => {
  it('lists the supported integrations and file formats on the default plan cards', () => {
    for (const { plans, tools } of [en, ptBR, zhCN, ru]) {
      expect(plans.rowIntegrations).toContain('PostHog')
      if (!tools.planRowImportTools) expect(tools.planImport).toBe(plans.rowImportWeb)
      if (!tools.planRowExportTools) expect(tools.planExport).toBe(plans.rowExportFiles)
    }
  })

  /* the type already demands every key; this catches what it cannot see */
  it.each([
    ['pt-BR', ptBR],
    ['zh-CN', zhCN],
    ['ru', ru],
  ] as const)(
    'gives %s the same keys, the same plural shape and the same placeholders as English',
    (_locale, catalog) => {
      const translated = new Map(entries(catalog))
      for (const [key, source] of entries(en)) {
        const message = translated.get(key)
        expect(message, key).toBeDefined()
        expect(typeof message, key).toBe(typeof source)
        expect(placeholders(message!), key).toEqual(placeholders(source))
      }
      expect(translated.size).toBe(entries(en).length)
    },
  )
})

describe('translateIn', () => {
  it('fills placeholders and picks the plural form for the count', () => {
    expect(i18n.translateIn('en', 'settings.meterLeft', { left: 2, count: 5 })).toBe('2 of 5 free tasks left.')
    expect(i18n.translateIn('en', 'settings.meterLeft', { left: 1, count: 1 })).toBe('1 of 1 free task left.')
    expect(i18n.translateIn('pt-BR', 'settings.meterLeft', { left: 1, count: 1 })).toBe(
      '1 de 1 tarefa gratuita restante.',
    )
    expect(i18n.translateIn('zh-CN', 'settings.meterLeft', { left: 2, count: 5 })).toBe('剩余 2 / 5 次免费任务。')
    expect(i18n.translateIn('zh-CN', 'settings.meterLeft', { left: 1, count: 1 })).toBe('剩余 1 / 1 次免费任务。')
  })

  it.each([
    [0, 'фреймов'],
    [1, 'фрейм'],
    [2, 'фрейма'],
    [5, 'фреймов'],
    [11, 'фреймов'],
    [14, 'фреймов'],
    [21, 'фрейм'],
    [22, 'фрейма'],
    [25, 'фреймов'],
  ])('uses the Russian form for %i frames', (count, noun) => {
    expect(i18n.translateIn('ru', 'home.frames', { count })).toBe(`${count} ${noun}`)
  })

  it('falls back to English, then to the key, instead of rendering a blank', () => {
    const missing = 'settings.notThere' as MessageKey
    expect(i18n.translateIn('pt-BR', missing)).toBe('settings.notThere')
    expect(i18n.translateIn('zh-CN', missing)).toBe('settings.notThere')
  })
})

describe('locale', () => {
  it("uses the server's default until this browser picks a language", async () => {
    serverSays({ defaultLocale: 'pt-BR' })
    await i18n.initLocale()
    expect(i18n.getLocale()).toBe('pt-BR')
    expect(document.documentElement.lang).toBe('pt-BR')
    expect(i18n.t('shell.logOut')).toBe('Sair')

    i18n.setLocale('en')
    expect(i18n.getLocale()).toBe('en')
    expect(store.get('doop-locale')).toBe('en')
    expect(document.documentElement.lang).toBe('en')
  })

  it('does not ask the server when the browser already picked', async () => {
    store.set('doop-locale', 'pt-BR')
    serverSays({ defaultLocale: 'en' })
    await i18n.initLocale()
    expect(fetch).not.toHaveBeenCalled()
    expect(i18n.getLocale()).toBe('pt-BR')
  })

  it('applies Russian as the server default and lets the browser override it', async () => {
    serverSays({ defaultLocale: 'ru' })
    await i18n.initLocale()
    expect(document.documentElement.lang).toBe('ru')
    expect(i18n.t('shell.logOut')).toBe('Выйти')
    i18n.setLocale('en')
    expect(i18n.t('shell.logOut')).toBe('Log out')
  })

  it('applies zh-CN when the server sets it as default', async () => {
    serverSays({ defaultLocale: 'zh-CN' })
    await i18n.initLocale()
    expect(i18n.getLocale()).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(i18n.t('shell.logOut')).toBe('退出登录')
  })

  it('falls back to English when the server is unreachable or answers nonsense', async () => {
    serverSays({ defaultLocale: 'klingon' })
    await i18n.initLocale()
    expect(i18n.getLocale()).toBe('en')

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline')
      }),
    )
    await i18n.initLocale()
    expect(i18n.getLocale()).toBe('en')
  })
})
