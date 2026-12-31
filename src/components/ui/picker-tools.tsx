import { useState, useMemo, useEffect, useLayoutEffect, useRef, type ReactNode, type CSSProperties } from 'react'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './popover'
import { Pressable } from './pressable'
import { Input } from './input'
import { IconButton } from './icon-button'
import { PanelTab, PanelTabPanel, PanelTabs, PanelTabsRoot } from './panel'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { parseColor } from '@/lib/colorModel'
import { eyeDropper } from '@/lib/eyeDropper'
import { loadPageColors } from '@/lib/pageColors'
import {
  aliasOf,
  effectiveValue,
  isTokenName,
  nextTokenName,
  normalizeTokenName,
  resolveToken,
  sortTokens,
  tokenLabel,
  type DesignToken,
  type TokenType,
} from '../../../shared/designTokens'
import {
  ArrowLeftIcon,
  CheckIcon,
  EyedropperIcon,
  GridIcon,
  ListIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
  UnlinkIcon,
} from './icons'

interface TokenLibrary {
  tokens: readonly DesignToken[]
  theme?: string
  bound?: string
  onPick: (name: string) => void
}

export interface ColorLibrary extends TokenLibrary {
  literal: string | null
  onDetach: () => void
  onCreate: (name: string, value: string) => Promise<void>
}

const CHECKER: CSSProperties = {
  backgroundImage: 'conic-gradient(#d4d4d4 25%, #fff 0 50%, #d4d4d4 0 75%, #fff 0)',
  backgroundSize: '8px 8px',
}

const VIEW_KEY = 'doop:color-library-view'

export function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key)
    return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
  } catch {
    return fallback
  }
}

export function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    return
  }
}

export function PickerTools({
  actions,
  library,
  tokenMenu,
  children,
  pick,
  sample,
}: {
  actions?: ReactNode
  library?: ColorLibrary
  tokenMenu?: boolean
  children: ReactNode
  pick: (css: string) => void
  sample: (hex: string) => void
}) {
  const t = useT()
  const [tab, setTab] = useState(tokenMenu ? 'libraries' : 'custom')
  const [creating, setCreating] = useState(false)
  const Dropper = eyeDropper()
  if (creating && library && !tokenMenu)
    return (
      <>
        <div className="flex items-center gap-1">
          <IconButton aria-label={t('colorPicker.back')} onClick={() => setCreating(false)}>
            <ArrowLeftIcon size="rail" />
          </IconButton>
          <h3 className="text-body font-medium text-ink">{t('colorPicker.createToken')}</h3>
        </div>
        <CreateToken key={library.literal} library={library} onDone={() => setCreating(false)} />
      </>
    )
  const toolSize = actions ? 'size-[26px]' : undefined
  const dropper = Dropper && (
    <IconButton
      className={toolSize}
      aria-label={t('colorPicker.eyedropper')}
      onClick={() => {
        void new Dropper()
          .open()
          .then(({ sRGBHex }) => sample(sRGBHex))
          .catch(() => undefined)
      }}
    >
      <EyedropperIcon size="rail" />
    </IconButton>
  )
  const custom = (
    <>
      {children}
      <Swatches library={library} pick={pick} />
    </>
  )
  if (!library)
    return (
      <>
        {dropper}
        {custom}
      </>
    )
  return (
    <PanelTabsRoot value={tab} onValueChange={setTab} className={cn('min-w-0', !tokenMenu && 'gap-3')}>
      <div className={cn('flex items-center gap-1', tokenMenu && 'px-2 py-1.5')}>
        <PanelTabs aria-label={t('colorPicker.dialog')} className="flex-1">
          <PanelTab value="custom">{t('colorPicker.custom')}</PanelTab>
          <PanelTab value="libraries">{t('colorPicker.libraries')}</PanelTab>
        </PanelTabs>
        {(!tokenMenu || tab === 'custom') && dropper}
        {tokenMenu ? (
          <Popover open={creating} onOpenChange={setCreating}>
            <PopoverTrigger asChild>
              <IconButton className="size-7" aria-label={t('inspector.tokenCreate')} on={creating}>
                <PlusIcon size="rail" />
              </IconButton>
            </PopoverTrigger>
            <PopoverContent side="left" align="start" onEscapeKeyDown={(e) => e.stopPropagation()}>
              <h3 className="p-3 text-body font-medium">{t('colorPicker.createToken')}</h3>
              <CreateToken key={library.literal} library={library} onDone={() => setCreating(false)} />
            </PopoverContent>
          </Popover>
        ) : (
          <IconButton className={toolSize} aria-label={t('colorPicker.createToken')} onClick={() => setCreating(true)}>
            <PlusIcon size="rail" />
          </IconButton>
        )}
        {actions}
        {tokenMenu && (
          <PopoverClose asChild>
            <IconButton className="size-7" aria-label={t('common.close')}>
              <XIcon size="rail" />
            </IconButton>
          </PopoverClose>
        )}
      </div>
      <PanelTabPanel value="custom" className={cn('gap-3', tokenMenu && 'border-t border-line-soft p-3')}>
        {custom}
      </PanelTabPanel>
      <PanelTabPanel value="libraries">
        <TokenBrowser library={library} className={tokenMenu ? undefined : 'h-[320px]'} />
        {tokenMenu && library.bound && (
          <div className="shrink-0 border-t border-line-soft p-1.5">
            <PopoverClose
              onClick={library.onDetach}
              className="flex h-8 w-full items-center gap-2.5 rounded-row px-2 text-body text-ink-soft hover:bg-sub hover:text-ink"
            >
              <UnlinkIcon size={14} className="flex-none" />
              <span className="truncate">{t('inspector.tokenDetach', { name: tokenLabel(library.bound) })}</span>
            </PopoverClose>
          </div>
        )}
      </PanelTabPanel>
    </PanelTabsRoot>
  )
}

const SWATCH_GRID = 'grid h-[66px] grid-cols-8 content-start gap-1.5 overflow-y-auto p-1 [scrollbar-width:none]'

function Swatches({ library, pick }: { library?: ColorLibrary; pick: (css: string) => void }) {
  const t = useT()
  const [page, setPage] = useState<string[]>([])
  useEffect(() => loadPageColors(setPage), [])
  const colors = (
    <div className={SWATCH_GRID}>
      {page.map((css) => (
        <SwatchButton key={css} label={css.toUpperCase()} css={css} onClick={() => pick(css)} />
      ))}
      {!page.length && <p className="col-span-full text-caption text-ink-faint">{t('colorPicker.noPageColors')}</p>}
    </div>
  )
  if (!library)
    return (
      <div className="grid gap-1 border-t border-line-soft pt-2">
        <span className="text-caption text-ink-soft">{t('colorPicker.onThisPage')}</span>
        {colors}
      </div>
    )
  return (
    <PanelTabsRoot defaultValue="page" className="flex-none gap-2 border-t border-line-soft pt-2">
      <PanelTabs aria-label={t('colorPicker.swatchSource')}>
        <PanelTab value="page">{t('colorPicker.onThisPage')}</PanelTab>
        <PanelTab value="tokens">{t('colorPicker.tokens')}</PanelTab>
      </PanelTabs>
      <PanelTabPanel value="page">{colors}</PanelTabPanel>
      <PanelTabPanel value="tokens">
        <TokenGrid library={library} />
      </PanelTabPanel>
    </PanelTabsRoot>
  )
}

function TokenGrid({ library }: { library: ColorLibrary }) {
  const t = useT()
  const tokens = sortTokens(library.tokens.filter((token) => token.type === 'color'))
  return (
    <div className={SWATCH_GRID}>
      <TokenSwatches tokens={tokens} library={library} />
      {!tokens.length && <p className="col-span-full text-caption text-ink-faint">{t('colorPicker.noTokens')}</p>}
    </div>
  )
}

function TokenSwatches({ tokens, library }: { tokens: DesignToken[]; library: TokenLibrary }) {
  return tokens.map((token) => (
    <SwatchButton
      key={token.name}
      label={tokenLabel(token.name)}
      css={resolveToken(library.tokens, token.name, library.theme) ?? 'transparent'}
      selected={library.bound === token.name}
      onClick={() => library.onPick(token.name)}
    />
  ))
}

function SwatchButton({
  label,
  css,
  onClick,
  selected,
}: {
  label: string
  css: string
  onClick: () => void
  selected?: boolean
}) {
  return (
    <Pressable
      title={label}
      aria-label={label}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'aspect-square w-full rounded-tag outline-none hover:ring-2 hover:ring-line focus-visible:ring-2 focus-visible:ring-brand',
        selected && 'ring-2 ring-brand',
      )}
    >
      <span className="block size-full overflow-hidden rounded-tag inset-ring inset-ring-line" style={CHECKER}>
        <span className="block size-full" style={{ backgroundColor: css }} />
      </span>
    </Pressable>
  )
}

function groupTokens(tokens: readonly DesignToken[]): { group: string; tokens: DesignToken[] }[] {
  const first = (token: DesignToken) => tokenLabel(token.name).split(/[-_]/)[0] ?? ''
  const counts = new Map<string, number>()
  for (const token of tokens) counts.set(first(token), (counts.get(first(token)) ?? 0) + 1)
  const groups = new Map<string, DesignToken[]>()
  for (const token of tokens) {
    const name = tokenLabel(token.name)
    const group = name.includes('-') && (counts.get(first(token)) ?? 0) > 1 ? first(token) : ''
    const list = groups.get(group)
    if (list) list.push(token)
    else groups.set(group, [token])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0))
    .map(([group, list]) => ({ group, tokens: list }))
}

const COLOR_TYPES = ['color'] as const

export function TokenBrowser({
  library,
  types = COLOR_TYPES,
  emptyMessage,
  className,
}: {
  library: TokenLibrary
  types?: readonly TokenType[]
  emptyMessage?: string
  className?: string
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [view, setView] = useState(() => stored(VIEW_KEY, ['list', 'grid'] as const, 'list'))
  const colors = types.length === 1 && types[0] === 'color'
  const grid = colors && view === 'grid'
  const options = useMemo(
    () => sortTokens(library.tokens.filter((token) => types.includes(token.type))),
    [library.tokens, types],
  )
  const results = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = results.current
    if (!list) return
    const selected = list.querySelector<HTMLElement>('[aria-pressed="true"]')
    list.scrollTop = selected && !query ? selected.offsetTop - (list.clientHeight - selected.offsetHeight) / 2 : 0
  }, [library.bound, grid, query])

  if (!options.length)
    return <p className="p-3 text-label text-ink-soft">{emptyMessage ?? t('colorPicker.noTokens')}</p>

  const q = query.trim().toLowerCase()
  const matching = q
    ? options.filter(
        (token) =>
          token.name.toLowerCase().includes(q) || effectiveValue(token, library.theme).toLowerCase().includes(q),
      )
    : options
  const groups = colors ? groupTokens(matching) : [{ group: '', tokens: matching }]
  const toggleView = () => {
    const next = grid ? 'list' : 'grid'
    setView(next)
    remember(VIEW_KEY, next)
  }
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-y border-line-soft px-3 py-1.5">
        <label className="flex h-7 min-w-0 flex-1 items-center gap-2 text-ink-soft focus-within:text-ink">
          <SearchIcon size={14} className="flex-none" />
          <Input
            variant="bare"
            inputSize="auto"
            aria-label={t('colorPicker.search')}
            placeholder={t('colorPicker.search')}
            className="w-full min-w-0 bg-transparent desktop:text-body text-ink outline-none placeholder:text-ink-faint"
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {colors && (
          <IconButton
            className="-mr-1 size-7"
            aria-label={grid ? t('colorPicker.listView') : t('colorPicker.gridView')}
            onClick={toggleView}
          >
            {grid ? <ListIcon size="rail" /> : <GridIcon size="rail" />}
          </IconButton>
        )}
      </div>
      <div
        ref={results}
        role="group"
        aria-label={t('inspector.tokenPick')}
        className={cn('relative max-h-[320px] overflow-y-auto py-1.5', className)}
      >
        {!matching.length ? (
          <p className="break-words px-3 py-2 text-label text-ink-soft">{t('colorPicker.noMatch', { query })}</p>
        ) : (
          groups.map(({ group, tokens }) => (
            <section key={group} role="group" aria-label={group || t('colorPicker.ungrouped')}>
              {group && <h4 className="px-3 py-1.5 text-caption font-medium text-ink-soft">{group}</h4>}
              {grid ? (
                <div className="grid grid-cols-8 gap-1.5 px-3 py-1.5">
                  <TokenSwatches tokens={tokens} library={library} />
                </div>
              ) : (
                tokens.map((token) => <TokenRow key={token.name} token={token} library={library} />)
              )}
            </section>
          ))
        )}
      </div>
    </div>
  )
}

function TokenRow({ token, library }: { token: DesignToken; library: TokenLibrary }) {
  const selected = library.bound === token.name
  const value = effectiveValue(token, library.theme)
  const label = tokenLabel(token.name)
  return (
    <Pressable
      aria-label={label}
      aria-description={value}
      aria-pressed={selected}
      title={`${label} · ${value}`}
      onClick={() => library.onPick(token.name)}
      className="flex h-9 w-full items-center gap-2.5 px-3 text-left text-body text-ink hover:bg-sub aria-pressed:bg-brand/15"
    >
      {token.type === 'color' && (
        <span className="size-[18px] flex-none overflow-hidden rounded-tag inset-ring inset-ring-line" style={CHECKER}>
          <span
            className="block size-full"
            style={{ backgroundColor: resolveToken(library.tokens, token.name, library.theme) ?? 'transparent' }}
          />
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="max-w-[40%] truncate font-mono text-caption text-ink-soft">
        {token.type === 'fontFamily' ? value.split(',')[0]!.trim() : value}
      </span>
      <span className="grid w-3.5 flex-none place-items-center">{selected && <CheckIcon size={14} />}</span>
    </Pressable>
  )
}

function CreateToken({ library, onDone }: { library: ColorLibrary; onDone: () => void }) {
  const t = useT()
  const [name, setName] = useState(() => tokenLabel(nextTokenName(library.tokens, 'color')))
  const [value, setValue] = useState(library.literal ?? '')
  const target = useRef<ColorLibrary | null>(null)
  useLayoutEffect(() => {
    target.current = library
    return () => {
      target.current = null
    }
  }, [library])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const typed = normalizeTokenName(name)
  const alias = aliasOf(value)
  const color = alias ? resolveToken(library.tokens, alias, library.theme) : value
  const ready = !busy && isTokenName(typed) && !!color && CSS.supports('color', color) && parseColor(color) !== null
  return (
    <form
      className="flex flex-col gap-2 px-3 pb-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (!ready) return
        setBusy(true)
        setError(null)
        library
          .onCreate(typed, value.trim())
          .then(() => {
            if (!target.current) return
            target.current.onPick(typed)
            onDone()
          })
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message.replace(/^\d+\s*/, '') : t('colorPicker.createFailed')),
          )
          .finally(() => setBusy(false))
      }}
    >
      <label className="flex h-7 items-center gap-1.5 rounded-row bg-sub px-2 focus-within:bg-surface focus-within:shadow-elevation-1-focus">
        <span className="w-11 flex-none text-caption text-ink-faint">{t('colorPicker.tokenName')}</span>
        <Input
          variant="bare"
          inputSize="auto"
          aria-label={t('colorPicker.tokenName')}
          autoFocus
          className="w-full min-w-0 bg-transparent font-mono desktop:text-caption"
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="flex h-7 items-center gap-1.5 rounded-row bg-sub px-2 text-label focus-within:bg-surface focus-within:shadow-elevation-1-focus">
        <span className="w-11 flex-none text-caption text-ink-faint">{t('colorPicker.tokenValue')}</span>
        <Input
          variant="bare"
          inputSize="auto"
          className="min-w-0 flex-1 font-mono desktop:text-caption"
          aria-label={t('colorPicker.tokenValue')}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={busy}
        />
      </div>
      {error && <p className="text-caption text-accent-ink">{error}</p>}
      <Pressable
        focus="ring"
        type="submit"
        disabled={!ready}
        className="h-7 rounded-row bg-ink text-center text-label font-medium text-paper disabled:opacity-30"
      >
        {busy ? t('colorPicker.creating') : t('colorPicker.create')}
      </Pressable>
    </form>
  )
}
