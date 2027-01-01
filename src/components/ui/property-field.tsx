import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import { useCanvasLayout } from '@/hooks/use-mobile'
import { PickerTools, stored, remember, type ColorLibrary } from './picker-tools'
import { parseColor, cssColor, toHex, hsvToRgb, rgbToHsv } from '@/lib/colorModel'
import { HexColorPicker } from 'react-colorful'
import { hexToRgb, rgbToHex } from '../../../shared/cmyk'
import { hslToRgb, rgbToHsl } from '@/lib/colorChannels'
import { rgbToHex as cssHex } from '@/lib/cssValues'
import { Button } from './button'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from './popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './select'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { useValueScrub } from '@/hooks/use-value-scrub'
import { slidePosition, useValueSlide } from '@/hooks/use-value-slide'
import { resolveToken, tokenLabel } from '../../../shared/designTokens'
import { BracesIcon, ChevronDownIcon, UnlinkIcon } from './icons'

// Inputs and token names share an even line height so centering in a 26px
// row rounds to the same baseline even at fractional panel positions.
const fieldCls =
  'group relative flex h-[26px] min-h-[26px] min-w-0 flex-1 shrink-0 items-center gap-1 rounded-[7px] bg-sub px-2 font-mono text-[11px] leading-[18px] text-ink focus-within:bg-surface focus-within:shadow-elevation-1-focus'
const unitCls = 'ml-auto flex-none font-sans text-[10.5px] text-ink-ghost'
const scrubUnitCls =
  'self-stretch content-center -mr-2 pr-2 pl-1 cursor-ew-resize touch-none select-none hover:text-ink'
/* a field's icon is its scrub handle, widened to the field's edge so it is easy to catch */
const scrubIconCls = 'self-stretch -ml-2 w-[22px] pl-2 cursor-ew-resize touch-none select-none hover:text-ink'

/** A field's whole text, selected (a triple-click, a tab into it) to be
 *  typed over, stays selected when a new value replaces it: setting an
 *  input's value drops the selection, and the keys typed next would land
 *  after the new value instead of replacing it. The returned `onSelect`
 *  tracks the selection; `onChange` forgets it, so a typed key is never
 *  selected and typed over by the next. */
function useWholeSelection(input: RefObject<HTMLInputElement | null>, text: string) {
  const whole = useRef(false)
  useLayoutEffect(() => {
    const el = input.current
    if (el && whole.current && el.ownerDocument.activeElement === el) el.select()
  }, [input, text])
  return {
    onSelect: (event: { currentTarget: HTMLInputElement }) => {
      const el = event.currentTarget
      whole.current = el.value !== '' && el.selectionStart === 0 && el.selectionEnd === el.value.length
    },
    onChange: () => {
      whole.current = false
    },
  }
}

/** A click on a field's unit, scrub handle or slider track that never moved:
 *  the text takes the focus with its value selected, ready to be typed over. */
function editText(input: RefObject<HTMLInputElement | null>) {
  input.current?.focus()
  input.current?.select()
}

/** A field's box (`data-field`, where a token menu finds the field it sits in):
 *  the label of its text input. A field bound to a token holds no text input,
 *  and a label hands every click inside it to the first control it holds, the
 *  token's name, so a bound field is a plain box. */
function FieldShell({
  bound,
  ...props
}: HTMLAttributes<HTMLElement> & { bound: boolean; ref?: (node: HTMLElement | null) => void }) {
  return bound ? <div data-field {...props} /> : <label data-field {...props} />
}

/** The panel owns CSS snapshots and persistence; fields only own the gesture. */
export const PropertyScrubContext = createContext<{
  onStart: () => void
  onEnd: (cancel: boolean) => void
} | null>(null)

/** A late read after saving one field must not overwrite text already typed into another. */
export const PropertyReadContext = createContext<unknown>(null)

/** A read-only field in the same shell, for values the rail reports but does not edit. */
export function StaticField({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn(fieldCls, 'text-ink-soft', className)}>{children}</div>
}

export function FieldUnit({ children }: { children: ReactNode }) {
  return <span className={unitCls}>{children}</span>
}

export function PropertySection({
  title,
  action,
  children,
}: {
  title: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="border-b border-line-soft px-3 pt-[7px] pb-2.5 last:border-b-0">
      <div className="mb-[5px] flex min-h-5 items-center justify-between">
        <h3 className="text-[12px] font-normal text-ink-soft">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

export function PropertyRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mt-1.5 grid min-h-[26px] grid-cols-[58px_1fr] items-center gap-1.5">
      <span className="truncate text-[11.5px] text-ink-faint" title={label}>
        {label}
      </span>
      <div className="flex min-w-0 gap-1.5">{children}</div>
    </div>
  )
}

export interface FieldToken {
  name: string
  value: string | null
  onDetach: () => void
  /** opens the field's token picker */
  onPick: () => void
  /** the picker is open */
  picking: boolean
}

function TokenButton({ token, lead, className }: { token: FieldToken; lead: ReactNode; className: string }) {
  const t = useT()
  return (
    <button
      type="button"
      data-token-chip
      aria-haspopup="dialog"
      aria-expanded={token.picking}
      className={cn('group/token flex min-w-0 flex-1 items-center self-stretch text-left outline-none', className)}
      title={t('inspector.tokenBound', { name: token.value ? `${token.name} (${token.value})` : token.name })}
      onClick={token.onPick}
    >
      {lead}
      <span className="-ml-0.5 min-w-0 truncate rounded-[4px] bg-paper-deep px-1 font-mono text-[11px] text-ink group-hover/token:bg-line group-focus-visible/token:ring-1 group-focus-visible/token:ring-brand group-aria-expanded/token:bg-line">
        {token.name}
      </span>
    </button>
  )
}

/** The lead of a bound field's `TokenButton`, lit with its pill. */
const tokenLeadCls = 'group-hover/token:text-ink group-aria-expanded/token:text-ink'

function TokenDetach({ token }: { token: FieldToken }) {
  const t = useT()
  return (
    <button
      type="button"
      aria-label={t('inspector.tokenDetach', { name: token.name })}
      title={t('inspector.tokenDetach', { name: token.name })}
      className="-mr-[3px] ml-auto grid h-[18px] w-[18px] flex-none place-items-center rounded-[4px] text-ink-ghost outline-none hover:bg-line hover:text-ink focus-visible:ring-1 focus-visible:ring-brand"
      onClick={token.onDetach}
    >
      <UnlinkIcon size={11} />
    </button>
  )
}

export function NumberField({
  label,
  value,
  unit: u,
  prefix,
  trailing,
  token,
  disabled,
  placeholder,
  className,
  onCommit,
  min = 0,
  max = Infinity,
  slider,
}: {
  label?: string
  value: number | null
  unit: string
  prefix?: ReactNode
  /** a control after the unit: the token menu */
  trailing?: ReactNode
  token?: FieldToken
  disabled?: boolean
  placeholder?: string
  className?: string
  onCommit: (v: number) => void
  min?: number
  max?: number
  /** the field doubles as a slider over this range: press and drag across it
   *  to set the value by the pointer's place; a click still edits the text */
  slider?: readonly [number, number]
}) {
  const t = useT()
  const input = useRef<HTMLInputElement>(null)
  const shown = value === null ? '' : String(value)
  const [draft, setDraft] = useState(shown)
  /* keys typed since the field last committed or took up a value */
  const [typed, setTyped] = useState(false)
  const selection = useWholeSelection(input, draft)
  const read = useContext(PropertyReadContext)
  const [seen, setSeen] = useState({ value: shown, read, scrubbing: false })
  const scrubLifecycle = useContext(PropertyScrubContext)
  const scrub = useValueScrub({
    ...scrubLifecycle,
    value: draft,
    enabled: !disabled && draft.trim() !== '' && Number.isFinite(Number(draft)),
    min,
    max,
    onChange: (v) => {
      setTyped(false)
      setDraft(v)
      onCommit(Number(v))
    },
    onClick: () => editText(input),
  })
  const slide = useValueSlide({
    ...scrubLifecycle,
    value: Number(draft),
    range: slider,
    enabled: !disabled && !token && draft.trim() !== '',
    onChange: (v) => {
      const next = Math.min(max, Math.max(min, v))
      setTyped(false)
      setDraft(String(next))
      onCommit(next)
    },
    onClick: () => editText(input),
  })
  const dragging = scrub.scrubbing || slide.sliding
  // A reply received during the drag still needs to replace the draft on
  // release, even when CSS constrained or rounded it back to the old value.
  if (seen.value !== shown || seen.read !== read || seen.scrubbing !== dragging) {
    setSeen({ value: shown, read, scrubbing: dragging })
    if (!dragging && !typed) setDraft(shown)
  }
  function commit() {
    setTyped(false)
    if (dragging) return
    const n = Number(draft)
    if (typed && draft.trim() !== '' && Number.isFinite(n) && n !== value) {
      const next = Math.min(max, Math.max(min, n))
      setDraft(String(next))
      onCommit(next)
    } else setDraft(shown)
  }
  // Percentage fields show the changing number alone, including during a drag.
  const fill = slide.canSlide && slider && u !== '%' ? slidePosition(Number(draft), slider) : null
  const handle = scrub.canScrub
    ? {
        'data-scrub': true,
        title: t('inspector.scrubHint'),
        onPointerDown: scrub.onPointerDown,
        onClick: (e: MouseEvent) => e.preventDefault(),
      }
    : {}
  const iconHandle = !!prefix && !token
  const unitHandle = !iconHandle && scrub.canScrub
  /* a unit that is not the handle selects the value too, where the label would put the caret after it */
  const unitClick = (e: MouseEvent) => {
    e.preventDefault()
    editText(input)
  }
  return (
    <FieldShell
      bound={!!token}
      className={cn(
        fieldCls,
        /* the whole field slides until it is being typed into */
        slide.canSlide && 'overflow-hidden cursor-ew-resize focus-within:cursor-auto',
        fill !== null && '[&:hover:not(:focus-within)>[data-slide]]:opacity-100',
        disabled && 'opacity-50',
        className,
      )}
      onPointerDown={slide.onPointerDown}
    >
      {fill !== null && (
        <span
          aria-hidden
          data-slide
          className={cn(
            'pointer-events-none absolute inset-0 transition-opacity duration-100',
            slide.sliding ? 'opacity-100' : 'opacity-0',
          )}
        >
          <span className="absolute inset-y-0 left-0 bg-ink/10" style={{ width: `${fill * 100}%` }} />
          <span
            className="absolute top-1/2 h-3.5 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_0_0_0.5px_rgba(0,0,0,.12),0_1px_2px_rgba(0,0,0,.25)]"
            style={{ left: `clamp(5px, ${fill * 100}%, calc(100% - 5px))` }}
          />
        </span>
      )}
      <span className="relative flex min-w-0 flex-1 items-baseline gap-1">
        {prefix && !token && (
          <span
            className={cn(
              'grid w-3.5 flex-none place-items-center font-sans text-ink-faint',
              typeof prefix !== 'string' && 'self-center',
              iconHandle && scrub.canScrub && scrubIconCls,
            )}
            aria-hidden
            {...(iconHandle ? handle : {})}
          >
            {prefix}
          </span>
        )}
        {token ? (
          <TokenButton
            token={token}
            className="gap-1"
            lead={
              prefix && (
                <span
                  className={cn('grid w-3.5 flex-none place-items-center font-sans text-ink-faint', tokenLeadCls)}
                  aria-hidden
                >
                  {prefix}
                </span>
              )
            }
          />
        ) : (
          <input
            ref={input}
            aria-label={label}
            disabled={disabled}
            placeholder={placeholder}
            className={cn(
              'w-full min-w-0 bg-transparent font-mono text-[11px] text-ink outline-none placeholder:text-ink-faint',
              trailing && 'group-hover:pr-6',
              slide.canSlide && 'cursor-[inherit]',
            )}
            value={draft}
            inputMode="decimal"
            onSelect={selection.onSelect}
            onChange={(e) => {
              selection.onChange()
              setTyped(true)
              setDraft(e.target.value)
            }}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault()
                const n = Number(draft) || 0
                const next = Math.min(max, Math.max(min, n + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1)))
                setTyped(false)
                setDraft(String(next))
                onCommit(next)
              }
            }}
          />
        )}
      </span>
      {token ? (
        <TokenDetach token={token} />
      ) : (
        <span
          data-unit
          className={cn(unitCls, 'relative', unitHandle && scrubUnitCls)}
          {...(unitHandle ? handle : { onClick: unitClick })}
        >
          {u}
        </span>
      )}
      {/* over the value's tail, left of the unit, so a scrub on the unit still finds it */}
      {trailing && <span className="absolute inset-y-0 right-7 flex items-center">{trailing}</span>}
    </FieldShell>
  )
}

export function TextField({
  label,
  value,
  mixed = false,
  unit: u,
  placeholder,
  className,
  onCommit,
  onEditStart,
  onEditEnd,
  readOnly,
  scrub: scrubbable = false,
  min,
  resetOnCommit,
  disabled,
}: {
  label?: string
  value: string
  mixed?: boolean
  unit?: string
  placeholder?: string
  /** `font-sans` on a field holding prose rather than a value */
  className?: string
  onCommit: (v: string) => void
  onEditStart?: () => void
  onEditEnd?: () => void
  readOnly?: boolean
  scrub?: boolean
  min?: number
  resetOnCommit?: boolean
  disabled?: boolean
}) {
  const t = useT()
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState(value)
  const [typed, setTyped] = useState(false)
  const selection = useWholeSelection(input, draft)
  const read = useContext(PropertyReadContext)
  const [seen, setSeen] = useState({ value, read, scrubbing: false })
  const scrubLifecycle = useContext(PropertyScrubContext)
  const scrub = useValueScrub({
    ...scrubLifecycle,
    value: draft,
    enabled: scrubbable && !disabled && !readOnly,
    min,
    onChange: (v) => {
      setTyped(false)
      setDraft(v)
      onCommit(v)
    },
    onClick: () => editText(input),
  })
  if (seen.value !== value || seen.read !== read || seen.scrubbing !== scrub.scrubbing) {
    setSeen({ value, read, scrubbing: scrub.scrubbing })
    if (!scrub.scrubbing && !typed) setDraft(value)
  }
  function commit() {
    setTyped(false)
    if (scrub.scrubbing) return
    const changed = typed && (mixed || draft !== value)
    if (changed) onCommit(draft)
    if (!changed || resetOnCommit) setDraft(value)
  }
  return (
    <label className={cn(fieldCls, className)}>
      <input
        ref={input}
        aria-label={label}
        className="w-full min-w-0 bg-transparent font-[inherit] text-[length:inherit] text-ink outline-none placeholder:text-ink-faint disabled:opacity-50"
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        onSelect={selection.onSelect}
        onChange={(e) => {
          selection.onChange()
          setTyped(true)
          setDraft(e.target.value)
        }}
        readOnly={readOnly}
        onFocus={onEditStart}
        onBlur={() => {
          commit()
          onEditEnd?.()
        }}
        onKeyDown={(e) => {
          if (mixed && !draft && (e.key === 'Backspace' || e.key === 'Delete')) setTyped(true)
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
      />
      {u && (
        <span
          data-unit
          data-scrub={scrub.canScrub || undefined}
          className={cn(unitCls, scrub.canScrub && scrubUnitCls)}
          title={scrub.canScrub ? t('inspector.scrubHint') : undefined}
          onPointerDown={scrub.onPointerDown}
          onClick={(e) => {
            /* a scrub hands its click over itself; elsewhere the label would put the caret after the value */
            e.preventDefault()
            if (!scrub.canScrub) editText(input)
          }}
        >
          {u}
        </span>
      )}
    </label>
  )
}

/** A CSS length keeps its unit while dragging; keywords remain editable text. */
export function LengthField({
  label,
  value,
  onCommit,
  placeholder,
}: {
  label?: string
  value: string | null
  onCommit: (v: string) => void
  placeholder?: string
}) {
  const length = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]+)?$/.exec(value ?? '')
  const unit = length?.[2] ?? 'px'
  return (
    <TextField
      label={label}
      value={length?.[1] ?? value ?? ''}
      mixed={value === null}
      unit={unit}
      placeholder={placeholder}
      scrub
      min={0}
      onCommit={(v) => onCommit(/^-?(?:\d+\.?\d*|\.\d+)$/.test(v.trim()) ? `${v.trim()}${unit}` : v)}
    />
  )
}

export function SelectField<T extends string>({
  value,
  options,
  label,
  placeholder,
  className,
  disabled,
  token,
  trailing,
  onEditStart,
  onChange,
}: {
  disabled?: boolean
  /** null shows `placeholder` (a mixed value) until an option is picked */
  value: T | null
  /* consecutive options sharing a `group` render under one <optgroup> */
  options: { value: T; label: string; group?: string }[]
  label?: string
  placeholder?: string
  className?: string
  token?: FieldToken
  /** a control before the chevron: the token menu */
  trailing?: ReactNode
  onEditStart?: () => void
  onChange: (v: T) => void
}) {
  /* the token menu sits left of the chevron, as a number field's sits left of its unit */
  const menu = trailing && <span className="absolute inset-y-0 right-7 flex items-center">{trailing}</span>
  if (token)
    return (
      <FieldShell bound className={cn(fieldCls, 'font-sans text-[11.5px]', className)}>
        <TokenButton token={token} lead={null} className="gap-1" />
        {/* the broken chain in the chevron's place */}
        <TokenDetach token={token} />
        {menu}
      </FieldShell>
    )
  const runs: { group?: string; options: typeof options }[] = []
  for (const o of options) {
    const last = runs.at(-1)
    if (last && last.group === o.group) last.options.push(o)
    else runs.push({ group: o.group, options: [o] })
  }
  const items = (list: typeof options) =>
    list.map((o) => (
      <option key={o.value} value={o.value}>
        {o.label}
      </option>
    ))
  return (
    <span data-field className={cn(fieldCls, 'font-sans text-[11.5px]', className)}>
      <select
        onFocus={onEditStart}
        onPointerDown={onEditStart}
        aria-label={label}
        className={cn(
          'w-full min-w-0 appearance-none bg-transparent pr-3 text-ink outline-none disabled:opacity-50',
          trailing && 'group-hover:pr-[42px]',
        )}
        value={value ?? ''}
        disabled={disabled}
        /* a native select only ever reports one of the options it was given */
        onChange={(e) => e.target.value !== '' && onChange(e.target.value as T)}
      >
        {value === null && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {runs.map((run, i) =>
          run.group ? (
            <optgroup key={`${run.group}-${i}`} label={run.group}>
              {items(run.options)}
            </optgroup>
          ) : (
            items(run.options)
          ),
        )}
      </select>
      <ChevronDownIcon width={10} height={10} className="pointer-events-none absolute right-[9px] text-ink-faint" />
      {menu}
    </span>
  )
}

const FORMATS = ['Hex', 'RGB', 'HSL', 'HSB', 'CSS'] as const
const FORMAT_KEY = 'doop:color-format'
type PickerOptions = {
  library?: ColorLibrary
  alpha?: number
  onPaint?: (hex: string, alpha: number) => void
  onAlpha?: (alpha: number) => void
  /** Space between the swatch and its popover, including any preceding fields. */
  sideOffset?: number
  opacity?: ReactNode
  /** Page and multi-selection edits save a drag as one change on release. */
  commitOnEnd?: boolean
  onPreview?: (color: string | null) => void
}

/** Swatch + hex. Typing a hex or picking from the swatch commits; clearing
 *  the text removes the color. */
export function ColorField({
  value,
  label,
  swatch,
  clearable = true,
  mixed = false,
  picker,
  placeholder,
  className,
  onCommit,
}: {
  value: string | null
  label?: string
  swatch?: ReactNode
  clearable?: boolean
  mixed?: boolean
  picker?: PickerOptions
  /** shown for a null value in place of "none" (a mixed color) */
  placeholder?: string
  className?: string
  onCommit: (v: string | null) => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const field = useRef<HTMLElement>(null)
  const library = picker?.library
  const bound = library?.bound
  const resolved = bound && library ? resolveToken(library.tokens, bound, library.theme) : null
  const fallback = open && !value ? parseColor(resolved) : null
  const token =
    bound && library
      ? {
          name: tokenLabel(bound),
          value: resolved,
          picking: open,
          onPick: () => setOpen(true),
          onDetach: library.onDetach,
        }
      : undefined
  const shown = value ?? ''
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState(shown)
  const [typed, setTyped] = useState(false)
  const selection = useWholeSelection(input, draft)
  const read = useContext(PropertyReadContext)
  const [seen, setSeen] = useState({ value: shown, read })
  if (seen.value !== shown || seen.read !== read) {
    setSeen({ value: shown, read })
    if (!typed) setDraft(shown)
  }
  function commit() {
    setTyped(false)
    if (!typed) {
      setDraft(shown)
      return
    }
    const v = draft.trim().toLowerCase()
    if (v === '') {
      if (!clearable) setDraft(shown)
      else if (value !== null || mixed) onCommit(null)
      return
    }
    const hex = v.startsWith('#') ? v : `#${v}`
    if (/^#[0-9a-f]{6}$/.test(hex)) {
      if (hex !== value) onCommit(hex)
    } else setDraft(shown)
  }
  return (
    <>
      <FieldShell
        bound={!!token}
        ref={(node) => {
          field.current = node
        }}
        className={cn(fieldCls, 'gap-1.5', className)}
      >
        {token ? (
          <>
            {swatch}
            <TokenButton
              token={token}
              className="gap-1.5"
              lead={
                swatch ? undefined : (
                  <span
                    className="size-4 flex-none rounded-tag inset-ring inset-ring-line"
                    style={{ background: resolved ?? value ?? 'transparent' }}
                  />
                )
              }
            />
            <TokenDetach token={token} />
          </>
        ) : (
          <>
            {swatch ?? (
              <ColorSwatch
                label={label ? t('inspector.pickLabel', { label: label.toLowerCase() }) : t('inspector.pickColor')}
                value={value}
                onCommit={onCommit}
                {...picker}
              />
            )}
            <input
              ref={input}
              aria-label={label}
              className={cn(
                'w-full min-w-0 bg-transparent font-mono uppercase text-ink outline-none placeholder:normal-case placeholder:text-ink-faint phone:text-base desktop:text-[11px]',
                library && 'group-hover:pr-[42px]',
              )}
              value={draft}
              placeholder={placeholder ?? t('inspector.colorNone')}
              onSelect={selection.onSelect}
              onChange={(e) => {
                selection.onChange()
                setTyped(true)
                setDraft(e.target.value)
              }}
              onBlur={commit}
              onKeyDown={(e) => {
                if (mixed && !draft && (e.key === 'Backspace' || e.key === 'Delete')) setTyped(true)
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
            />
            {library && (
              <span className="absolute inset-y-0 right-7 flex items-center">
                <button
                  type="button"
                  data-token-trigger
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  aria-label={t('inspector.tokenPick')}
                  title={t('inspector.tokenPick')}
                  className="grid size-[18px] place-items-center rounded-tag text-ink-faint opacity-0 hover:bg-line hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
                  onClick={() => setOpen(true)}
                >
                  <BracesIcon size={11} />
                </button>
              </span>
            )}
          </>
        )}
      </FieldShell>
      {library && open && (
        <Popover open onOpenChange={setOpen}>
          <PopoverAnchor virtualRef={field} />
          <PopoverContent
            align="end"
            aria-label={t('inspector.tokenPick')}
            onEscapeKeyDown={(e) => e.stopPropagation()}
            onInteractOutside={(e) => {
              const trigger = e.target instanceof Element && e.target.closest('[data-token-chip], [data-token-trigger]')
              if (trigger && field.current?.contains(trigger)) e.preventDefault()
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              if (document.activeElement === document.body)
                field.current?.querySelector<HTMLElement>('[data-token-chip], [data-token-trigger]')?.focus()
            }}
          >
            <ColorPicker
              {...picker}
              tokenMenu
              color={value ?? (fallback ? toHex(fallback) : '#ffffff')}
              library={{
                ...library,
                onPick: (name) => {
                  library.onPick(name)
                  setOpen(false)
                },
              }}
              onChange={onCommit}
            />
          </PopoverContent>
        </Popover>
      )}
    </>
  )
}

/** A swatch opens the same editor as a solid fill. Only the picker needs a
 * six-digit value. Keep CSS token values as authored until a color is picked. */
export function ColorSwatch({
  value,
  label,
  sideOffset = 24,
  library,
  alpha,
  onPaint,
  onAlpha,
  opacity,
  disabled,
  className,
  commitOnEnd,
  onPreview,
  onCommit,
}: PickerOptions & {
  value: string | null
  label: string
  disabled?: boolean
  className?: string
  onCommit: (hex: string) => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const [initial, setInitial] = useState('#ffffff')
  const phone = useCanvasLayout() === 'phone'
  const liveHex = value ? cssHex(value, true) : '#ffffff'
  return (
    <Popover
      onOpenChange={(open) => {
        if (open && !liveHex && button.current) {
          const computed = parseColor(getComputedStyle(button.current).backgroundColor)
          setInitial(computed ? toHex(computed) : '#ffffff')
        }
        if (!open) onPreview?.(null)
      }}
    >
      <PopoverTrigger asChild>
        <Button
          ref={button}
          variant="bare"
          size="icon-sm"
          className={cn('size-4 cursor-pointer rounded-tag border-0 inset-ring inset-ring-line', className)}
          style={{ backgroundColor: value || 'transparent' }}
          aria-label={label}
          title={label}
          disabled={disabled}
        />
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        side={phone ? 'top' : 'left'}
        sideOffset={phone ? 8 : sideOffset}
        align={phone ? 'center' : 'start'}
        className="p-3"
        onEscapeKeyDown={(e) => e.stopPropagation()}
      >
        <ColorPicker
          color={liveHex ?? initial}
          opacity={opacity}
          library={library}
          alpha={alpha}
          onPaint={onPaint}
          onAlpha={onAlpha}
          commitOnEnd={commitOnEnd}
          onPreview={onPreview}
          onChange={onCommit}
        />
      </PopoverContent>
    </Popover>
  )
}

/** Formats change only the readout. Colors reach the document through the
 * same edit path as the spectrum, with opacity and token binding owned by the caller. */
export function ColorPicker({
  actions,
  color,
  tokenMenu,
  onChange,
  commitOnEnd,
  onPreview,
  hexField,
  library,
  alpha = 1,
  onPaint,
  onAlpha,
  opacity,
}: Omit<PickerOptions, 'sideOffset'> & {
  actions?: ReactNode
  color: string
  tokenMenu?: boolean
  onChange: (hex: string) => void
  hexField?: ReactNode
}) {
  const t = useT()
  const [format, setFormat] = useState<string>(() => stored(FORMAT_KEY, FORMATS, 'Hex'))
  const [preview, setPreview] = useState<string | null>(null)
  const shown = preview ?? color
  const rgb = hexToRgb(shown) ?? [255, 255, 255]
  // Gray has no hue, and black and white have no saturation. Keep the
  // user's values so they can enter H, S, L in any order even from white.
  const [edited, setEdited] = useState<{ hex: string; format: string; values: [number, number, number] } | null>(null)
  const isHsb = format === 'HSB'
  const polar = isHsb || format === 'HSL'
  const rgba = { r: rgb[0], g: rgb[1], b: rgb[2], a: alpha }
  const hsv = rgbToHsv(rgba)
  const channels =
    edited?.hex === shown && edited.format === format
      ? edited.values
      : isHsb
        ? [hsv.h, hsv.s * 100, hsv.v * 100]
        : polar
          ? rgbToHsl(rgb)
          : rgb
  const labels = polar
    ? [t('inspector.hue'), t('inspector.saturation'), isHsb ? t('colorPicker.brightness') : t('inspector.lightness')]
    : [t('inspector.red'), t('inspector.green'), t('inspector.blue')]
  function changeChannel(index: number, value: number) {
    const next: [number, number, number] = [channels[0]!, channels[1]!, channels[2]!]
    next[index] = Math.round(value)
    const hex = isHsb
      ? toHex(hsvToRgb({ h: next[0], s: next[1] / 100, v: next[2] / 100, a: alpha }))
      : rgbToHex(polar ? hslToRgb(next) : next)
    setEdited(polar ? { hex, format, values: next } : null)
    if (hex !== shown) onChange(hex)
  }
  function pick(css: string) {
    const next = parseColor(css)
    if (!next) return
    setEdited(null)
    if (onPaint) onPaint(toHex(next), next.a)
    else onChange(toHex(next))
  }
  return (
    <div
      className="grid gap-3 outline-none"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && document.activeElement === document.body)
          e.currentTarget.focus({ preventScroll: true })
        // The spectrum has keyboard sliders. Keep their keys off the selected layer.
        if (!e.metaKey && !e.ctrlKey) e.stopPropagation()
      }}
    >
      <PickerTools actions={actions} library={library} tokenMenu={tokenMenu} pick={pick} sample={onChange}>
        <HexColorPicker
          className="fill-picker"
          /* Feeding the preview back in can cancel a fast drag before the final change. */
          color={color}
          onChange={(hex) => {
            setEdited(null)
            if (commitOnEnd) {
              setPreview(hex)
              onPreview?.(hex)
            } else onChange(hex)
          }}
          onChangeEnd={
            commitOnEnd
              ? (hex) => {
                  setPreview(null)
                  onChange(hex)
                  onPreview?.(null)
                }
              : undefined
          }
        />
        {onAlpha && <AlphaSlider color={shown} alpha={alpha} commit={onAlpha} commitOnEnd={commitOnEnd} />}
        <div className="flex items-center gap-1.5">
          <Select
            value={format}
            onValueChange={(next) => {
              setFormat(next)
              remember(FORMAT_KEY, next)
            }}
          >
            <SelectTrigger
              size="field"
              className="w-[60px] shrink-0 shadow-none! hover:shadow-none!"
              aria-label={t('inspector.colorFormat')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent onEscapeKeyDown={(e) => e.stopPropagation()}>
              {FORMATS.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex min-w-0 flex-1 gap-px overflow-hidden rounded-row bg-line-soft focus-within:ring-1 focus-within:ring-brand [&_[data-field]]:rounded-none [&_[data-field]]:px-1.5">
            {format === 'CSS' ? (
              <TextField
                label="CSS"
                value={cssColor(rgba)}
                resetOnCommit
                onCommit={(text) => {
                  const css = text.trim()
                  if (CSS.supports('color', css) && !/^(var\(|currentcolor|inherit|initial|unset|revert)/i.test(css))
                    pick(css)
                }}
              />
            ) : format === 'Hex' ? (
              ((preview === null ? hexField : undefined) ?? (
                <ColorField
                  label={t('inspector.hexColor')}
                  clearable={false}
                  value={alpha === 0 ? null : shown}
                  swatch={
                    <span
                      className="size-4 shrink-0 rounded-tag inset-ring inset-ring-line"
                      style={{ background: shown }}
                    />
                  }
                  onCommit={(hex) => {
                    if (hex) onChange(hex)
                  }}
                />
              ))
            ) : (
              channels.map((value, i) => (
                <NumberField
                  key={format + i}
                  label={labels[i]}
                  className="gap-0.5 px-1!"
                  unit={polar ? (i === 0 ? '°' : '%') : format[i]!}
                  value={Math.round(value)}
                  max={polar ? (i === 0 ? 360 : 100) : 255}
                  onCommit={(n) => changeChannel(i, n)}
                />
              ))
            )}
            {format !== 'CSS' && opacity && <div className="flex w-[50px] shrink-0">{opacity}</div>}
          </div>
        </div>
      </PickerTools>
    </div>
  )
}

function AlphaSlider({
  color,
  alpha,
  commit,
  commitOnEnd,
}: {
  color: string
  alpha: number
  commit: (value: number) => void
  commitOnEnd?: boolean
}) {
  const t = useT()
  const scrub = useContext(PropertyScrubContext)
  const editing = useRef<'pointer' | 'key' | null>(null)
  const endPreview = useRef<((cancel: boolean) => void) | null>(null)
  const [draft, setDraft] = useState<number | null>(null)
  const [pending, setPending] = useState<{ from: number; steps: number[] } | null>(null)
  const percent = Math.round(alpha * 100)
  if (pending && pending.from !== percent) {
    const index = pending.steps.indexOf(percent)
    setPending(
      index < 0 || index === pending.steps.length - 1 ? null : { from: percent, steps: pending.steps.slice(index + 1) },
    )
  }
  useLayoutEffect(() => () => endPreview.current?.(true), [])
  function finish(cancel = false) {
    if (endPreview.current) endPreview.current(cancel)
    else if (!cancel && editing.current && draft !== null) {
      if (editing.current === 'key') setPending({ from: percent, steps: [...(pending?.steps ?? []), draft] })
      commit(draft / 100)
    }
    endPreview.current = null
    editing.current = null
    setDraft(null)
  }
  return (
    <input
      type="range"
      min={0}
      max={100}
      aria-label={t('colorPicker.opacity')}
      value={draft ?? pending?.steps.at(-1) ?? percent}
      className="h-3 w-full cursor-ew-resize appearance-none rounded-pill accent-ink inset-ring inset-ring-line-soft"
      style={{
        background:
          'linear-gradient(to right,transparent,' +
          color +
          '),repeating-conic-gradient(var(--line) 0 25%,var(--surface) 0 50%) 0 0/8px 8px',
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || editing.current) return
        setPending(null)
        editing.current = 'pointer'
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onChange={(e) => {
        const n = e.target.valueAsNumber
        if (!editing.current) {
          setPending(null)
          return commit(n / 100)
        }
        setDraft(n)
        if (editing.current === 'pointer' && !commitOnEnd && scrub) {
          if (!endPreview.current) {
            scrub.onStart()
            endPreview.current = scrub.onEnd
          }
          commit(n / 100)
        }
      }}
      onKeyDown={(e) => {
        if (e.key.startsWith('Arrow') && !editing.current) editing.current = 'key'
      }}
      onKeyUp={(e) => {
        if (e.key.startsWith('Arrow') && editing.current === 'key') finish()
      }}
      onBlur={() => {
        finish(editing.current !== 'key')
        setPending(null)
      }}
      onPointerUp={() => finish()}
      onLostPointerCapture={() => finish(true)}
      onPointerCancel={() => finish(true)}
    />
  )
}
