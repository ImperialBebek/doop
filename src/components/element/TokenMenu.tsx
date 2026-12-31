import { useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  isTokenName,
  nextTokenName,
  normalizeTokenName,
  tokenLabel,
  type DesignToken,
  type TokenType,
} from '../../../shared/designTokens'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { TOKEN_TYPE_LABEL } from '../TokensPanel'
import { IconButton } from '../ui/icon-button'
import { BracesIcon, PlusIcon, UnlinkIcon, XIcon } from '../ui/icons'
import { Input } from '../ui/input'
import { TokenBrowser } from '../ui/picker-tools'
import { Popover, PopoverAnchor, PopoverClose, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Pressable } from '../ui/pressable'

export async function createFieldToken(canvasId: string, name: string, type: TokenType, value: string) {
  const { results, tokens: next } = await api.createTokens(canvasId, [{ name, type, value }])
  const [result] = results
  if (result?.result === 'error') throw new Error(result.message)
  const state = useStore.getState()
  if (state.canvas?.id === canvasId) state.setTokensLocal(next, state.canvas.tokenThemes ?? [])
}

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
      await createFieldToken(canvasId, typed, type, value.trim())
      onPick(typed)
      close()
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : t('inspector.tokenCreateFailed'))
    } finally {
      setBusy(false)
    }
  }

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
        aria-label={t('inspector.tokenPick')}
        className="flex flex-col"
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
        <div className="flex shrink-0 items-center gap-1 py-1.5 pr-2 pl-3">
          <h3 className="flex-1 text-body font-medium">{t('colorPicker.tokens')}</h3>
          {literal !== null && (
            <Popover open={creating} onOpenChange={(next) => (next ? startCreating() : setCreating(false))}>
              <PopoverTrigger asChild>
                <IconButton
                  className="size-7"
                  aria-label={t('inspector.tokenCreate')}
                  title={t('inspector.tokenCreate')}
                  on={creating}
                >
                  <PlusIcon size="rail" />
                </IconButton>
              </PopoverTrigger>
              {/* beside the list, Figma's "create variable" sheet; a nested
                  popover so it stays inside the viewport like the list does */}
              <PopoverContent
                side="left"
                align="start"
                sideOffset={14}
                className="p-3"
                onEscapeKeyDown={(e) => e.stopPropagation()}
              >
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void create()
                  }}
                >
                  <h3 className="pb-1 text-body font-medium">
                    {t('inspector.tokenNewTitle', { type: t(TOKEN_TYPE_LABEL[type]).toLowerCase() })}
                  </h3>
                  <label className="flex h-7 items-center gap-1.5 rounded-row bg-sub px-2 focus-within:bg-surface focus-within:shadow-elevation-1-focus">
                    <span className="w-10 flex-none text-micro text-ink-faint">{t('inspector.tokenName')}</span>
                    <Input
                      variant="bare"
                      inputSize="auto"
                      aria-label={t('inspector.tokenNewName')}
                      autoFocus
                      className="font-mono desktop:text-caption"
                      value={name}
                      disabled={busy}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                  <label className="flex h-7 items-center gap-1.5 rounded-row bg-sub px-2 focus-within:bg-surface focus-within:shadow-elevation-1-focus">
                    <span className="w-10 flex-none text-micro text-ink-faint">{t('inspector.tokenValue')}</span>
                    <Input
                      variant="bare"
                      inputSize="auto"
                      aria-label={t('inspector.tokenValue')}
                      className="font-mono desktop:text-caption"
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
          <PopoverClose asChild>
            <IconButton className="size-7" aria-label={t('common.close')}>
              <XIcon size="rail" />
            </IconButton>
          </PopoverClose>
        </div>
        <TokenBrowser
          types={types}
          library={{
            tokens,
            theme,
            bound: bound?.name,
            onPick: (name) => {
              onPick(name)
              close()
            },
          }}
          emptyMessage={literal === null ? t('inspector.tokenNone') : t('inspector.tokenNoneCreate')}
        />
        {bound && (
          <div className="shrink-0 border-t border-line-soft p-1.5">
            <Pressable
              className="flex h-8 items-center gap-2.5 rounded-row px-2 text-body text-ink-soft hover:bg-sub hover:text-ink"
              onClick={() => {
                onDetach()
                close()
              }}
            >
              <UnlinkIcon size={14} className="flex-none" />
              <span className="truncate">{t('inspector.tokenDetach', { name: tokenLabel(bound.name) })}</span>
            </Pressable>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
