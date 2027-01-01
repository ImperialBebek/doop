import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { resolveToken } from '../../../shared/designTokens'
import type { Frame } from '../../../shared/types'
import { useCanvasLayout } from '@/hooks/use-mobile'
import { useT } from '@/lib/i18n'
import type { StylePatch } from '@/lib/frameBridge'
import { withOpacity, splitCss } from '@/lib/fillOpacity'
import { cn } from '@/lib/utils'
import { ImageFill, ImageSettings, ImageSizing, resolveImage } from '../ImageFill'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { IconButton } from '../ui/icon-button'
import { Tooltip } from '../ui/tooltip'
import { BlendIcon, GripVerticalIcon, ImageIcon, LayersIcon, MinusIcon, PlusIcon, XIcon } from '../ui/icons'
import { Popover, PopoverAnchor, PopoverClose, PopoverContent, PopoverTrigger } from '../ui/popover'
import type { ColorLibrary } from '../ui/picker-tools'
import { ColorPicker, NumberField, PropertySection, TextField } from '../ui/property-field'
import { Segmented, SegmentedItem } from '../ui/segmented'
import { gradientCss, paint, type Stop } from './gradient'
import { GradientEditor } from './GradientEditor'
import { useFillGesture } from './useFillGesture'
import { asGradient, fillPatch, imageFill, readFills, solid, type Background, type Fill } from './stack'

type Props = {
  frame: Frame
  guarded: boolean
  selector: string
  info: Background
  apply: (patch: StylePatch) => void
  libraryFor: (stop: Stop, edit: (patch: Partial<Stop>) => void) => ColorLibrary
  renderColor: (stop: Stop, edit: (patch: Partial<Stop>) => void, swatch?: ReactNode) => ReactNode
}

const BLEND_GROUPS = [
  ['normal'],
  ['darken', 'multiply', 'color-burn'],
  ['lighten', 'screen', 'color-dodge'],
  ['overlay', 'soft-light', 'hard-light'],
  ['difference', 'exclusion'],
  ['hue', 'saturation', 'color', 'luminosity'],
] as const

const BLEND_MODES = BLEND_GROUPS.flat()

function BlendMenu({ value, onChange }: { value: string; onChange: (mode: string) => void }) {
  const t = useT()
  const mode = BLEND_MODES.find((item) => item === value)
  const label = t('colorPicker.blend')
  return (
    <DropdownMenu>
      <Tooltip label={mode ? `${label} · ${t(`colorPicker.blend-${mode}`)}` : label}>
        <DropdownMenuTrigger asChild>
          <IconButton className="h-[26px] w-[30px] bg-sub" aria-label={label} on={value !== 'normal'}>
            <BlendIcon size={15} />
          </IconButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent width="sm" onEscapeKeyDown={(event) => event.stopPropagation()}>
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {BLEND_GROUPS.map((group, index) => (
            <Fragment key={group[0]}>
              {index > 0 && <DropdownMenuSeparator className="-mx-1.5" />}
              {group.map((item) => (
                <DropdownMenuRadioItem key={item} value={item} check="start" className="min-h-6 py-0.5 text-label">
                  {t(`colorPicker.blend-${item}`)}
                </DropdownMenuRadioItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const white = { color: '#ffffff', alpha: 1, position: 0 }
const action = 'size-5 rounded-tag text-ink-faint'
const canFade =
  typeof CSS !== 'undefined' && CSS.supports('background-image', withOpacity('linear-gradient(red, blue)', 0.5))

export function BackgroundFill({ info, apply, ...props }: Props) {
  const t = useT()
  const fills = readFills(info)
  const { nudge } = useFillGesture()
  // Number rows from the bottom. The new top row only exists once the
  // frame reports the edit, so its picker never opens on the previous fill.
  const [openRow, setOpenRow] = useState<number | null>(null)
  function showPicker(row: number, open: boolean) {
    // Outside-click dismissal can arrive after the next picker opens.
    if (open) setOpenRow(row)
    else setOpenRow((current) => (current === row ? null : current))
  }
  const [drag, setDrag] = useState<{ from: number; slot: number; pointer: number } | null>(null)
  const list = useRef<HTMLDivElement>(null)
  // Every row writes the whole CSS list. A second edit (including a click
  // just after blur) must include the first until the frame sends a fresh read.
  const pendingEdit = useRef<{ inline: Background['inline']; written: Background['inline']; fills: Fill[] } | null>(
    null,
  )
  function currentFills() {
    return pendingEdit.current?.inline === info.inline ? pendingEdit.current.fills : fills
  }
  function replace(index: number, fill: Fill) {
    const next = currentFills().slice()
    next[index] = fill
    save(next)
  }
  // A slot is a gap in the original list, including both ends. Leave the
  // source in place until release so the midpoints don't move.
  function slotAt(y: number) {
    const rows = list.current!.children
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i]!.getBoundingClientRect()
      if (y < rect.top + rect.height / 2) return i
    }
    return rows.length
  }
  function save(next: Fill[]) {
    // Diff against the last write too. Returning to the original order in
    // one key burst must undo the intermediate image and sizing lists.
    const inline = pendingEdit.current?.inline === info.inline ? pendingEdit.current.written : info.inline
    const patch = fillPatch({ ...info, inline }, next, props.guarded)
    const written = { ...inline }
    for (const [name, value] of Object.entries(patch)) {
      if (value === null) delete written[name]
      else written[name] = value
    }
    pendingEdit.current = { inline: info.inline, written, fills: next }
    apply(patch)
  }
  function move(from: number, to: number) {
    if (to < 0 || to >= fills.length || from === to) return
    const next = currentFills().slice()
    next.splice(to, 0, ...next.splice(from, 1))
    save(next)
    list.current?.querySelectorAll<HTMLButtonElement>('[data-grip]')[to]?.focus()
  }
  return (
    <PropertySection
      title={t('inspector.sectionFill')}
      action={
        <Button
          variant="bare"
          size="icon-sm"
          className={action}
          title={t('inspector.addFill')}
          aria-label={t('inspector.addFill')}
          onClick={() => {
            setOpenRow(fills.length + 1)
            save([solid(fills.length ? { ...white, color: '#000000', alpha: 0.2 } : white), ...currentFills()])
          }}
        >
          <PlusIcon size="rail" />
        </Button>
      }
    >
      {info.image?.kind === 'img' && (
        <ImageFill frame={props.frame} selector={props.selector} image={info.image} apply={apply} />
      )}
      <div ref={list} className="-mx-3 grid not-empty:-my-[3px]">
        {fills.map((fill, i) => (
          <div
            key={fills.length - i}
            data-fill={fill.kind}
            className={cn('relative flex min-w-0 items-center gap-1 px-3 py-[3px]', drag?.from === i && 'bg-brand/10')}
          >
            {(drag?.slot === i || (i === fills.length - 1 && drag?.slot === fills.length)) && (
              <span
                aria-hidden
                data-drop-slot={drag.slot}
                className={cn(
                  'pointer-events-none absolute inset-x-0 z-10 h-px bg-ink/75',
                  drag.slot === i ? 'top-0' : 'bottom-0',
                )}
              />
            )}
            {fills.length > 1 && (
              <Button
                variant="bare"
                size="icon-sm"
                className="-ml-2 h-[26px] w-5 cursor-grab touch-none rounded-tag text-ink-faint active:cursor-grabbing"
                data-grip=""
                aria-label={t('inspector.reorderFill')}
                title={t('inspector.reorderFillHint')}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && drag) {
                    e.stopPropagation()
                    setDrag(null)
                  }
                  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
                  e.stopPropagation()
                  e.preventDefault()
                  // A key burst keeps its first callback, even while the frame
                  // is replying to earlier moves and focus follows the grip.
                  let index = i
                  nudge(e.key === 'ArrowUp' ? -1 : 1, (step) => {
                    const to = index + step
                    if (to < 0 || to >= fills.length) return
                    move(index, to)
                    index = to
                  })
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0 || !e.isPrimary) return
                  e.currentTarget.setPointerCapture(e.pointerId)
                  setDrag({ from: i, slot: slotAt(e.clientY), pointer: e.pointerId })
                }}
                onPointerMove={(e) => {
                  if (drag?.pointer !== e.pointerId) return
                  const slot = slotAt(e.clientY)
                  if (slot !== drag.slot) setDrag({ ...drag, slot })
                }}
                onPointerUp={(e) => {
                  if (drag?.pointer !== e.pointerId) return
                  const slot = slotAt(e.clientY)
                  move(drag.from, slot > drag.from ? slot - 1 : slot)
                  setDrag(null)
                }}
                onPointerCancel={() => setDrag(null)}
                onLostPointerCapture={() => setDrag(null)}
              >
                <GripVerticalIcon size="rail" />
              </Button>
            )}
            <FillRow
              {...props}
              open={openRow === fills.length - i}
              setOpen={(open) => showPicker(fills.length - i, open)}
              multiple={fills.length > 1}
              fill={fill}
              canCrop={!props.guarded && info.image?.kind === 'background'}
              replace={(next) => replace(i, next)}
              remove={() => save(currentFills().filter((_, index) => index !== i))}
            />
          </div>
        ))}
      </div>
    </PropertySection>
  )
}

type RowProps = Omit<Props, 'info' | 'apply'> & {
  open: boolean
  setOpen: (open: boolean) => void
  multiple: boolean
  fill: Fill
  canCrop: boolean
  replace: (fill: Fill) => void
  remove: () => void
}

function validGradient(source: string, fill: Fill, library: ColorLibrary) {
  if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i.test(source) || splitCss(source).length !== 1) return false
  const resolved = source.replace(/var\(\s*(--[\w-]+)\s*\)/gi, (ref, name: string) => {
    const stop = fill.kind === 'gradient' && fill.gradient.stops.find((item) => item.token === name)
    return stop ? stop.color : (resolveToken(library.tokens, name, library.theme) ?? ref)
  })
  return (
    !/\b(?:var|env|attr)\(/i.test(resolved) &&
    CSS.supports('background-image', resolved) &&
    !CSS.supports('background-image', resolved + ')')
  )
}

function FillRow({
  frame,
  selector,
  guarded,
  libraryFor,
  open,
  setOpen,
  multiple,
  fill,
  canCrop,
  replace,
  remove,
  renderColor,
}: RowProps) {
  const t = useT()
  const phone = useCanvasLayout() === 'phone'
  const [imageBlend, setImageBlend] = useState<string | null>(null)
  const [selected, select] = useState(0)
  const [invalidCss, setInvalidCss] = useState(false)
  const type = imageBlend === null ? fill.kind : 'image'
  const mode = fill.settings['background-blend-mode']
  const blend = (
    <BlendMenu
      value={imageBlend ?? mode}
      onChange={(next) => {
        if (imageBlend !== null) setImageBlend(next)
        else if (next !== mode) replace({ ...fill, settings: { ...fill.settings, 'background-blend-mode': next } })
      }}
    />
  )
  const stop =
    fill.kind === 'solid'
      ? fill.stop
      : fill.kind === 'gradient'
        ? (fill.gradient.stops[selected] ?? fill.gradient.stops[0]!)
        : white
  const labels = { solid: t('inspector.solidFill'), gradient: t('inspector.gradientFill'), image: t('inspector.image') }
  const names = { linear: t('inspector.linear'), radial: t('inspector.radial'), conic: t('inspector.angular') }
  const label =
    fill.kind === 'gradient'
      ? names[fill.gradient.type]
      : fill.kind === 'other'
        ? t('inspector.complexFill')
        : labels[fill.kind]
  const preview =
    fill.kind === 'gradient' ? gradientCss(fill.gradient, true) : fill.kind === 'solid' ? paint(stop, true) : undefined
  const opacity = fill.kind === 'solid' ? stop.alpha : fill.kind === 'other' ? 1 : (fill.opacity ?? 1)
  function changeType(next: string) {
    setInvalidCss(false)
    setImageBlend(next === 'image' && fill.kind !== 'image' ? mode : null)
    if (next === fill.kind || next === 'image') return
    select(0)
    if (next === 'solid') {
      // A solid has no separate layer opacity. Fold it into the selected
      // stop, including when its color comes from a token.
      const color = opacity === 1 ? stop : { ...stop, alpha: stop.alpha * opacity, overrideAlpha: true }
      replace({ ...solid(color), settings: fill.settings })
    } else {
      replace(asGradient(stop, fill))
    }
  }
  function edit(patch: Partial<Stop>) {
    replace({ ...solid({ ...stop, ...patch }), settings: fill.settings })
  }
  const opacityField = (custom: boolean) =>
    fill.kind !== 'other' && (
      <NumberField
        label={t('inspector.fillOpacity')}
        unit="%"
        max={100}
        slider={[0, 100]}
        disabled={fill.kind !== 'solid' && !canFade}
        value={Math.round(opacity * 100)}
        onCommit={(value) => {
          if (fill.kind === 'solid')
            edit({ alpha: value / 100, token: custom ? undefined : fill.stop.token, overrideAlpha: true })
          else replace({ ...fill, opacity: value / 100 })
        }}
      />
    )
  function fields(swatch: ReactNode) {
    if (fill.kind === 'other') return swatch
    return (
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_54px] gap-px overflow-hidden rounded-row bg-line-soft focus-within:ring-1 focus-within:ring-brand [&_[data-field]]:rounded-none [&_[data-field]]:px-1.5">
        {fill.kind === 'solid' ? renderColor(stop, edit, swatch) : swatch}
        {opacityField(false)}
      </div>
    )
  }
  const trigger = (
    <PopoverTrigger asChild>
      <Button
        variant="bare"
        className={cn(
          'h-[26px] min-w-0 flex-1 justify-start gap-1.5 rounded-none bg-sub px-1.5 text-label font-normal text-ink data-[state=open]:bg-paper-deep',
          fill.kind === 'solid' && 'size-4 flex-none rounded-tag border-0 p-0',
        )}
        aria-label={fill.kind === 'image' ? t('inspector.imageFill') : t('inspector.editFill')}
        title={t('inspector.editFill')}
      >
        <span
          className="size-4 flex-none overflow-hidden rounded-tag"
          style={{ background: 'repeating-conic-gradient(var(--line) 0 25%,var(--surface) 0 50%) 0 0/8px 8px' }}
        >
          {fill.kind === 'image' ? (
            <img src={fill.src} alt="" className="size-full object-cover" style={{ opacity }} />
          ) : fill.kind === 'other' ? (
            <LayersIcon size="rail" />
          ) : (
            <span
              className="block size-full rounded-tag inset-ring inset-ring-line"
              style={{ background: preview, opacity: fill.kind === 'gradient' ? opacity : 1 }}
            />
          )}
        </span>
        {fill.kind !== 'solid' && <span className="truncate">{label}</span>}
      </Button>
    </PopoverTrigger>
  )
  // An upload may outlive this row or finish after a different type was chosen.
  const pending = useRef(0)
  useLayoutEffect(
    () => () => {
      pending.current++
    },
    [open, type],
  )
  const image =
    fill.kind === 'image'
      ? {
          kind: 'background' as const,
          src: fill.src,
          size: fill.settings['background-size'],
          position: fill.settings['background-position'],
          repeat: fill.settings['background-repeat'],
        }
      : null
  return (
    <>
      <Popover
        open={open}
        onOpenChange={(value) => {
          setOpen(value)
          setImageBlend(null)
          setInvalidCss(false)
          select(0)
        }}
      >
        <PopoverAnchor asChild>
          <div className="flex min-w-0 flex-1">{fields(trigger)}</div>
        </PopoverAnchor>
        <PopoverContent
          side={phone ? 'top' : 'left'}
          align={phone ? 'center' : 'start'}
          sideOffset={phone ? 8 : multiple ? 40 : 24}
          aria-label={type === 'image' ? t('inspector.imageFillSettings') : t('inspector.editFill')}
          onEscapeKeyDown={(e) => e.stopPropagation()}
          onCloseAutoFocus={(event) => {
            // Radix restores focus on a timer. Don't take it back from
            // another field or grip the user has already moved to.
            if (document.activeElement !== document.body) event.preventDefault()
          }}
        >
          <div className="flex items-center gap-1 border-b border-line-soft p-2">
            <Segmented
              aria-label={t('inspector.fillType')}
              className="min-w-0 flex-1 rounded-row bg-sub p-0.5"
              value={type}
              onValueChange={changeType}
            >
              {(['solid', 'gradient', 'image'] as const).map((kind) => (
                <SegmentedItem
                  key={kind}
                  value={kind}
                  title={labels[kind]}
                  className="flex h-6 min-h-0 min-w-0 flex-auto items-center justify-center gap-1 rounded-tag px-1 sm:flex-auto"
                >
                  {kind === 'image' ? (
                    <ImageIcon size="rail" />
                  ) : (
                    <span
                      className={cn(
                        'size-3 shrink-0 rounded-tag',
                        kind === 'solid'
                          ? 'bg-current'
                          : 'bg-linear-to-br from-current to-transparent inset-ring inset-ring-line',
                      )}
                    />
                  )}
                  <span className="truncate">{labels[kind]}</span>
                </SegmentedItem>
              ))}
            </Segmented>
            <PopoverClose asChild>
              <Button variant="bare" size="icon-sm" className={action} aria-label={t('common.close')}>
                <XIcon size="rail" />
              </Button>
            </PopoverClose>
          </div>
          {type === 'image' ? (
            <ImageSettings
              actions={blend}
              canvasId={frame.canvasId}
              src={image?.src ?? ''}
              onPick={async (resolve) => {
                const ticket = ++pending.current
                const src = await resolveImage(frame.id, selector, resolve, t)
                if (ticket !== pending.current) return
                replace(imageFill(src, fill, imageBlend ?? mode))
                setImageBlend(null)
              }}
            >
              {image && fill.kind === 'image' && (
                <ImageSizing
                  frame={frame}
                  selector={selector}
                  image={image}
                  canCrop={canCrop}
                  close={() => setOpen(false)}
                  apply={(patch) => replace({ ...fill, settings: { ...fill.settings, ...patch } })}
                />
              )}
            </ImageSettings>
          ) : (
            <div className="p-3">
              {fill.kind === 'gradient' ? (
                <GradientEditor
                  actions={blend}
                  gradient={fill.gradient}
                  selected={fill.gradient.stops[selected] ? selected : 0}
                  select={select}
                  renderColor={renderColor}
                  change={(patch) => {
                    setInvalidCss(false)
                    replace({ ...fill, source: undefined, gradient: { ...fill.gradient, ...patch } })
                  }}
                />
              ) : fill.kind === 'solid' ? (
                <ColorPicker
                  actions={blend}
                  color={stop.color}
                  alpha={stop.alpha}
                  library={libraryFor(stop, edit)}
                  onAlpha={(alpha) => edit({ alpha, token: undefined, overrideAlpha: true })}
                  onPaint={(color, alpha) =>
                    edit({ color, alpha, literal: undefined, token: undefined, overrideAlpha: false })
                  }
                  commitOnEnd={guarded}
                  onChange={(color) => edit({ color, token: undefined, literal: undefined })}
                  hexField={renderColor(
                    stop,
                    edit,
                    <span
                      className="size-4 shrink-0 rounded-tag inset-ring inset-ring-line"
                      style={{ background: preview }}
                    />,
                  )}
                  opacity={opacityField(true)}
                />
              ) : (
                <div className="flex items-center gap-2">
                  <p className="flex-1 text-label text-ink-soft">{t('inspector.replaceFill')}</p>
                  {blend}
                </div>
              )}
            </div>
          )}
          {type === fill.kind && (fill.kind === 'gradient' || fill.kind === 'other') && (
            <Collapsible className="border-t border-line-soft">
              <CollapsibleTrigger className="w-full px-3 py-2.5 text-label text-ink-soft hover:text-ink">
                {t('colorPicker.gradientCss')}
              </CollapsibleTrigger>
              <CollapsibleContent className="px-3 pb-3">
                <TextField
                  label={t('colorPicker.gradientCss')}
                  resetOnCommit
                  value={fill.source ?? (fill.kind === 'gradient' ? gradientCss(fill.gradient) : '')}
                  onEditStart={() => setInvalidCss(false)}
                  onCommit={(text) => {
                    const source = text.trim()
                    const valid = validGradient(source, fill, libraryFor(stop, edit))
                    setInvalidCss(!valid)
                    if (valid) replace({ ...fill, source })
                  }}
                />
                <div className="mt-1 grid text-caption">
                  <p className={cn('col-start-1 row-start-1 text-ink-soft', invalidCss && 'invisible')}>
                    {t('colorPicker.gradientHint')}
                  </p>
                  <p
                    role={invalidCss ? 'alert' : undefined}
                    className={cn('col-start-1 row-start-1 text-accent-ink', !invalidCss && 'invisible')}
                  >
                    {t('colorPicker.invalidGradient')}
                  </p>
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}
        </PopoverContent>
      </Popover>
      <Button
        variant="bare"
        size="icon-sm"
        className={action}
        title={t('inspector.removeFill')}
        aria-label={t('inspector.removeFill')}
        onClick={remove}
      >
        <MinusIcon size="rail" />
      </Button>
    </>
  )
}
