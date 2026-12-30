import { useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  effectiveValue,
  isTokenName,
  nextTokenName,
  normalizeTokenName,
  sortTokens,
  tokenLabel,
  type DesignToken,
  type TokenType,
} from '../../../shared/designTokens'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { TOKEN_TYPE_LABEL, TokenSwatch } from '../TokensPanel'
import { BracesIcon, CheckIcon, PlusIcon, UnlinkIcon } from '../ui/icons'
import { Input } from '../ui/input'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Pressable } from '../ui/pressable'

/** The button in a field that binds it to a token: the tokens that fit, and a form for a new one. */
export function TokenMenu({
  canvasId,
  types,
  tokens,
  theme,
  literal,
  bound,
  open,
  onOpenChange,
  onPick,
  onDetach,
}: {
  canvasId: string
  types: readonly TokenType[]
  tokens: readonly DesignToken[]
  /** the frame's theme: values and swatches are shown as that theme resolves them */
  theme?: string
  /** the field's current value, what a new token is made from; null when there is none */
  literal: string | null
  /** the token the field is bound to */
  bound?: DesignToken
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (name: string) => void
  onDetach: () => void
}) {
  const t = useT()
  const trigger = useRef<HTMLButtonElement>(null)
  /* the list was closed by a press or focus outside it */
  const closedOutside = useRef(false)
  /* inside a field, the list lines up with the field's edge rather than the button's; the field
     is also where the positioning finds the panel's scrolling, to follow the field */
  const fieldEdge = useRef({
    getBoundingClientRect: () =>
      (trigger.current?.closest('[data-field]') ?? trigger.current)?.getBoundingClientRect() ?? new DOMRect(),
    get contextElement() {
      return trigger.current?.closest('[data-field]') ?? trigger.current ?? undefined
    },
  })
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const type = types[0]!
  const options = sortTokens(tokens.filter((token) => types.includes(token.type)))
  const typed = normalizeTokenName(name)
  const canCreate = isTokenName(typed) && value.trim() !== '' && !busy

  function startCreating() {
    setValue(literal ?? '')
    setName(tokenLabel(nextTokenName(tokens, type)))
    setError(null)
    setCreating(true)
  }

  function close() {
    onOpenChange(false)
    setCreating(false)
  }

  async function create() {
    if (!canCreate) return
    setBusy(true)
    setError(null)
    try {
      const { results, tokens: next } = await api.createTokens(canvasId, [{ name: typed, type, value: value.trim() }])
      const [result] = results
      if (result?.result === 'error') throw new Error(result.message)
      /* the room will send the same list; applying it now shows the chip at once */
      const state = useStore.getState()
      if (state.canvas?.id === canvasId) state.setTokensLocal(next, state.canvas.tokenThemes ?? [])
      onPick(typed)
      close()
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : t('inspector.tokenCreateFailed'))
    } finally {
      setBusy(false)
    }
  }

  const swatch = type === 'color' && /^(#|rgb|hsl|oklch|oklab|color\()/i.test(value.trim())
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) setCreating(false)
      }}
    >
      <PopoverTrigger asChild ref={trigger}>
        <Pressable
          layout="inline"
          focus="ring"
          aria-label={t('inspector.tokenPick')}
          title={t('inspector.tokenPick')}
          className={cn(
            'grid size-[18px] flex-none place-items-center rounded-tag text-ink-faint opacity-0 transition-opacity hover:bg-line hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:bg-line data-[state=open]:text-ink data-[state=open]:opacity-100',
            /* a bound field opens the menu from the token itself */
            bound && 'invisible',
          )}
        >
          <BracesIcon size={11} />
        </Pressable>
      </PopoverTrigger>
      {/* mounted with the list: a virtual anchor mounted beside the trigger loses to it when
          StrictMode attaches the trigger's ref again, leaving the list at the window's corner */}
      {open && <PopoverAnchor virtualRef={fieldEdge} />}
      <PopoverContent
        align="end"
        className="w-[220px] p-1.5"
        /* a press on the field's own token name is that name's click, which keeps the list open */
        onInteractOutside={(e) => {
          const chip = e.target instanceof Element ? e.target.closest('[data-token-chip]') : null
          if (chip && trigger.current?.closest('[data-field]')?.contains(chip)) e.preventDefault()
          else closedOutside.current = true
        }}
        /* Esc closes the list only, never also deselecting the layer behind it */
        onEscapeKeyDown={(e) => e.stopPropagation()}
        /* bound, the trigger is hidden and takes no focus: closing returns it to the token's button,
           unless a press elsewhere closed it, whose focus stays where it went */
        onCloseAutoFocus={(e) => {
          const outside = closedOutside.current
          closedOutside.current = false
          const chip = trigger.current?.closest('[data-field]')?.querySelector<HTMLElement>('[data-token-chip]')
          if (outside || !chip) return
          e.preventDefault()
          chip.focus()
        }}
      >
        <div className="flex h-6 items-center justify-between pr-1 pl-2">
          <span className="text-caption text-ink-faint">{t('inspector.tokenHeading')}</span>
          {literal !== null && (
            <Popover open={creating} onOpenChange={(next) => (next ? startCreating() : setCreating(false))}>
              <PopoverTrigger asChild>
                <Pressable
                  layout="inline"
                  focus="ring"
                  aria-label={t('inspector.tokenCreate')}
                  title={t('inspector.tokenCreate')}
                  className="grid size-5 place-items-center rounded-tag text-ink-faint hover:bg-paper-deep hover:text-ink data-[state=open]:bg-paper-deep data-[state=open]:text-ink"
                >
                  <PlusIcon size={12} />
                </Pressable>
              </PopoverTrigger>
              {/* beside the list, Figma's "create variable" sheet; a nested
                  popover so it stays inside the viewport like the list does */}
              <PopoverContent side="left" align="start" sideOffset={14} className="w-[220px] p-2.5">
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void create()
                  }}
                >
                  <span className="px-0.5 text-caption text-ink-faint">
                    {t('inspector.tokenNewTitle', { type: t(TOKEN_TYPE_LABEL[type]).toLowerCase() })}
                  </span>
                  <label className="flex h-7 items-center gap-1.5 rounded-row bg-sub px-2 focus-within:bg-surface focus-within:shadow-elevation-1-focus">
                    <span className="w-10 flex-none text-micro text-ink-faint">{t('inspector.tokenName')}</span>
                    <Input
                      variant="bare"
                      inputSize="auto"
                      aria-label={t('inspector.tokenNewName')}
                      autoFocus
                      className="font-mono text-caption desktop:text-caption"
                      value={name}
                      disabled={busy}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                  <label className="flex h-7 items-center gap-1.5 rounded-row bg-sub px-2 focus-within:bg-surface focus-within:shadow-elevation-1-focus">
                    <span className="w-10 flex-none text-micro text-ink-faint">{t('inspector.tokenValue')}</span>
                    {swatch && (
                      <span className="size-3 flex-none rounded-tag border border-line" style={{ background: value }} />
                    )}
                    <Input
                      variant="bare"
                      inputSize="auto"
                      aria-label={t('inspector.tokenValue')}
                      className="font-mono text-caption desktop:text-caption"
                      value={value}
                      disabled={busy}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </label>
                  {error && <p className="px-0.5 text-micro text-accent-ink">{error}</p>}
                  <Pressable
                    type="submit"
                    focus="ring"
                    disabled={!canCreate}
                    className="h-7 rounded-row bg-ink text-center text-caption font-medium text-paper disabled:opacity-30"
                  >
                    {busy ? t('inspector.tokenCreating') : t('inspector.tokenCreateButton')}
                  </Pressable>
                </form>
              </PopoverContent>
            </Popover>
          )}
        </div>
        {options.length === 0 ? (
          <p className="px-2 py-1.5 text-caption text-ink-faint">
            {literal === null ? t('inspector.tokenNone') : t('inspector.tokenNoneCreate')}
          </p>
        ) : (
          <div
            role="listbox"
            aria-label={t('inspector.tokenPick')}
            className="flex max-h-[220px] flex-col overflow-y-auto"
          >
            {options.map((token) => (
              <Pressable
                key={token.name}
                role="option"
                aria-selected={token.name === bound?.name}
                className="flex h-7 items-center gap-2 rounded-row px-2 hover:bg-sub aria-selected:bg-sub"
                onClick={() => {
                  onPick(token.name)
                  close()
                }}
              >
                {/* only a color has a swatch to show: an empty square reads as a broken one */}
                {token.type === 'color' && <TokenSwatch token={token} tokens={tokens} size={12} theme={theme} />}
                <span className="min-w-0 flex-1 truncate font-mono text-caption text-ink">
                  {tokenLabel(token.name)}
                </span>
                <span className="max-w-[40%] flex-none truncate font-mono text-micro text-ink-faint">
                  {/* a font stack by its first family: the fallbacks after it are much the same */}
                  {token.type === 'fontFamily'
                    ? effectiveValue(token, theme).split(',')[0]!.trim()
                    : effectiveValue(token, theme)}
                </span>
                {/* every row keeps the tick's room, so the values line up whichever is ticked */}
                <span className="grid w-3 flex-none place-items-center">
                  {token.name === bound?.name && <CheckIcon size={12} className="text-ink" />}
                </span>
              </Pressable>
            ))}
          </div>
        )}
        {bound && (
          <div className="mt-1 border-t border-line-soft pt-1">
            <Pressable
              className="flex h-7 w-full items-center gap-2 rounded-row px-2 text-caption text-ink-soft hover:bg-sub hover:text-ink"
              onClick={() => {
                onDetach()
                close()
              }}
            >
              <UnlinkIcon size={12} className="flex-none" />
              {t('inspector.tokenDetach', { name: tokenLabel(bound.name) })}
            </Pressable>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
