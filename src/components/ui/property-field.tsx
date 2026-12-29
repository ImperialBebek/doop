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

import { HexColorPicker } from 'react-colorful'
import { hexToRgb, rgbToHex } from '../../../shared/cmyk'
import { hslToRgb, rgbToHsl } from '@/lib/colorChannels'
import { rgbToHex as cssHex } from '@/lib/cssValues'
import { Button } from './button'
import { Popover, PopoverContent, PopoverTrigger } from './popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './select'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { useValueScrub } from '@/hooks/use-value-scrub'
import { slidePosition, useValueSlide } from '@/hooks/use-value-slide'
import { ChevronDownIcon, UnlinkIcon } from './icons'

/* The dense property controls of an inspector rail: a 26px row with a label
   column and one or more 26px fields, each carrying a faint unit at its
   right edge. Every field keeps a draft while it is being typed into and
   commits on blur or Enter; a new value from outside replaces the draft, and
   so does the old one read again (`PropertyReadContext`), unless keys have
   been typed into it since: the panel re-reads the layer once an edit is
   saved, a few hundred ms later, just when the next field is being typed
   into, and replacing the draft then lost the keys already typed. */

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
function FieldShell({ bound, ...props }: HTMLAttributes<HTMLElement> & { bound: boolean }) {
  return bound ? <div data-field {...props} /> : <label data-field {...props} />
}

/** The panel owns CSS snapshots and persistence; fields only own the gesture. */
export const PropertyScrubContext = createContext<{
  onStart: () => void
  onEnd: (cancel: boolean) => void
} | null>(null)

/** The panel's last read of the layer that has every edit made here. After it a field no longer shows what was
 *  committed in it but its value, also when that is the one from before: CSS did not let it change, or the edit was
 *  undone before it was read. */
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

/** A design token the field's property is bound to (`var(--name)` inline):
 *  the field shows the name in place of the value. A click on the name opens
 *  the field's token picker; the broken chain beside it detaches the token. */
export interface FieldToken {
  name: string
  value: string | null
  /** the resolved color, for a swatch */
  swatch?: string
  onDetach: () => void
  /** opens the field's token picker */
  onPick: () => void
  /** the picker is open */
  picking: boolean
}

/** A bound field's body, one button from its lead (the field's icon, or a
 *  color's swatch) to the detach control: the token's name in a pill where
 *  the value would be, its text within a pixel of where the value's starts, opening the
 *  token picker. Hovering any of it, or the picker being open, lights the
 *  lead (`tokenLeadCls`) and the pill together. A token picker leaves a press
 *  on it (`data-token-chip`) to its own click. */
function TokenButton({ token, lead, className }: { token: FieldToken; lead: ReactNode; className: string }) {
  const t = useT()
  return (
    <button
      type="button"
      data-token-chip
      aria-haspopup="listbox"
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

/** The broken chain that detaches a field from its token, in the end mark's
 *  column: centred 14px from the field's edge, where a unit's "px" and a
 *  select's chevron sit, and as faint, so binding never moves or darkens that
 *  corner and the chains line up down the panel; its hover is the pill's. */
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
  /* the drag-to-adjust handle: the icon when the field has one, else the unit.
     The scrub hands a click to the text itself, so the click event, which also
     ends every drag, is cancelled before the label focuses the text. */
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
    if (typed && (mixed || draft !== value)) onCommit(draft)
    else setDraft(value)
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

type PickerOptions = {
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
  trailing,
  token,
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
  /** a control after the hex: the token menu */
  trailing?: ReactNode
  token?: FieldToken
  onCommit: (v: string | null) => void
}) {
  const t = useT()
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
  if (token)
    return (
      <FieldShell bound className={cn(fieldCls, 'gap-1.5', className)}>
        {swatch}
        <TokenButton
          token={token}
          className="gap-1.5"
          lead={
            swatch ? undefined : (
              <span
                className="size-4 flex-none rounded-tag inset-ring inset-ring-line"
                style={{ background: token.swatch ?? 'transparent' }}
              />
            )
          }
        />
        <TokenDetach token={token} />
        {trailing && <span className="absolute inset-y-0 right-7 flex items-center">{trailing}</span>}
      </FieldShell>
    )
  return (
    <FieldShell bound={false} className={cn(fieldCls, 'gap-1.5', className)}>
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
          'w-full min-w-0 bg-transparent font-mono text-[11px] uppercase text-ink outline-none placeholder:normal-case placeholder:text-ink-faint',
          trailing && 'group-hover:pr-[42px]',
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
      {trailing && <span className="absolute inset-y-0 right-7 flex items-center">{trailing}</span>}
    </FieldShell>
  )
}

/** A swatch opens the same editor as a solid fill. Only the picker needs a
 * six-digit value. Keep CSS token values as authored until a color is picked. */
export function ColorSwatch({
  value,
  label,
  sideOffset = 24,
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
  return (
    <Popover
      onOpenChange={(open) => {
        if (open && value && !hexToRgb(value) && button.current) {
          setInitial(cssHex(getComputedStyle(button.current).backgroundColor, true) ?? '#ffffff')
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
        side="left"
        sideOffset={sideOffset}
        align="start"
        className="p-3"
        onEscapeKeyDown={(e) => e.stopPropagation()}
      >
        <ColorPicker
          color={!value ? '#ffffff' : hexToRgb(value) ? value : initial}
          opacity={opacity}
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
  color,
  onChange,
  commitOnEnd,
  onPreview,
  hexField,
  opacity,
}: Omit<PickerOptions, 'sideOffset'> & {
  color: string
  onChange: (hex: string) => void
  hexField?: ReactNode
}) {
  const t = useT()
  const [format, setFormat] = useState('Hex')
  const [preview, setPreview] = useState<string | null>(null)
  const shown = preview ?? color
  const rgb = hexToRgb(shown) ?? [255, 255, 255]
  // Gray has no hue, and black and white have no saturation. Keep the
  // user's values so they can enter H, S, L in any order even from white.
  const [edited, setEdited] = useState<{ hex: string; hsl: [number, number, number] } | null>(null)
  const isHsl = format === 'HSL'
  const channels = isHsl ? (edited?.hex === shown ? edited.hsl : rgbToHsl(rgb)) : rgb
  const labels = isHsl
    ? [t('inspector.hue'), t('inspector.saturation'), t('inspector.lightness')]
    : [t('inspector.red'), t('inspector.green'), t('inspector.blue')]
  function changeChannel(index: number, value: number) {
    const next: [number, number, number] = [...channels]
    next[index] = Math.round(value)
    const hex = rgbToHex(isHsl ? hslToRgb(next) : next)
    setEdited(isHsl ? { hex, hsl: next } : null)
    if (hex !== shown) onChange(hex)
  }
  return (
    <div
      className="grid gap-3"
      onKeyDown={(e) => {
        // The spectrum has keyboard sliders. Keep their keys off the selected layer.
        if (!e.metaKey && !e.ctrlKey) e.stopPropagation()
      }}
    >
      <HexColorPicker
        className="fill-picker"
        /* never the color of the drag: a move late, it would pass for a new one and end the drag unsaved */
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
      <div className="flex items-center gap-1.5">
        <Select value={format} onValueChange={setFormat}>
          <SelectTrigger
            size="field"
            className="w-[60px] shrink-0 shadow-none! hover:shadow-none!"
            aria-label={t('inspector.colorFormat')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent onEscapeKeyDown={(e) => e.stopPropagation()}>
            {['Hex', 'RGB', 'HSL'].map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex min-w-0 flex-1 gap-px overflow-hidden rounded-row bg-line-soft focus-within:ring-1 focus-within:ring-brand [&_[data-field]]:rounded-none [&_[data-field]]:px-1.5">
          {format === 'Hex'
            ? ((preview === null ? hexField : undefined) ?? (
                <ColorField
                  label={t('inspector.hexColor')}
                  clearable={false}
                  value={shown}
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
            : channels.map((value, i) => (
                <NumberField
                  key={format + i}
                  label={labels[i]}
                  className="gap-0.5 px-1!"
                  unit={isHsl ? (i === 0 ? '°' : '%') : format[i]!}
                  value={Math.round(value)}
                  max={isHsl ? (i === 0 ? 360 : 100) : 255}
                  onCommit={(n) => changeChannel(i, n)}
                />
              ))}
          {opacity && <div className="flex w-[50px] shrink-0">{opacity}</div>}
        </div>
      </div>
    </div>
  )
}
