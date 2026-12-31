import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'
import { ArrowLeftIcon, ArrowRightIcon, MinusIcon, PlusIcon, RotationIcon, HistoryIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'
import { NumberField } from '../ui/property-field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { gradientCss, insertStop, type Gradient, type Stop } from './gradient'
import { percent, useFillGesture } from './useFillGesture'

export type RenderStopColor = (stop: Stop, edit: (patch: Partial<Stop>) => void) => ReactNode
const rowAction = 'size-5 rounded-tag text-ink-faint'

export function StopOpacity({ stop, edit }: { stop: Stop; edit: (patch: Partial<Stop>) => void }) {
  const t = useT()
  return (
    <NumberField
      label={t('inspector.stopOpacity')}
      unit="%"
      max={100}
      value={Math.round(stop.alpha * 100)}
      onCommit={(a) => edit({ alpha: a / 100, overrideAlpha: true })}
    />
  )
}

function GradientSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} size="field" className="flex-1 shadow-none! hover:shadow-none!">
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" onEscapeKeyDown={(e) => e.stopPropagation()}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function GradientEditor({
  actions,
  gradient,
  selected,
  select,
  change,
  renderColor,
}: {
  actions: ReactNode
  gradient: Gradient
  selected: number
  select: (index: number) => void
  change: (patch: Partial<Gradient>) => void
  renderColor: RenderStopColor
}) {
  const t = useT()
  const { drag, nudge } = useFillGesture()
  const [draft, setDraft] = useState<Gradient | null>(null)
  const g = draft ?? gradient
  function preview(patch: Partial<Gradient>) {
    setDraft({ ...gradient, ...patch })
    return () => change(patch)
  }
  const clearPreview = () => setDraft(null)
  const { stops, type } = g
  const linear = type === 'linear'
  const ramp = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<number | null>(null)
  function focus(index: number) {
    pendingFocus.current = index
  }
  useLayoutEffect(() => {
    const index = pendingFocus.current
    if (index === null || !stops[index]) return
    pendingFocus.current = null
    ramp.current?.querySelectorAll('button')[index]?.focus({ preventScroll: true })
  }, [stops])
  function place(stop: Stop, index?: number) {
    const next = stops.slice()
    if (index === undefined) next.push(stop)
    else next[index] = stop
    next.sort((a, b) => a.position - b.position)
    const at = next.indexOf(stop)
    select(at)
    return { at, next }
  }
  function put(stop: Stop, index?: number) {
    const { at, next } = place(stop, index)
    change({ stops: next })
    return at
  }
  function remove(index: number) {
    if (stops.length === 1) return
    const next = Math.min(index, stops.length - 2)
    select(next)
    focus(next)
    change({ stops: stops.filter((_, i) => i !== index) })
  }
  return (
    <>
      <div className="flex items-center gap-1.5">
        <GradientSelect
          label={t('inspector.gradientType')}
          value={type}
          options={[
            { value: 'linear', label: t('inspector.linear') },
            { value: 'radial', label: t('inspector.radial') },
            { value: 'conic', label: t('inspector.angular') },
          ]}
          onChange={(value) => change({ type: value as Gradient['type'], circle: true })}
        />
        {type === 'radial' ? (
          <GradientSelect
            label={t('colorPicker.radialShape')}
            value={g.circle ? 'circle' : 'ellipse'}
            options={[
              { value: 'circle', label: t('colorPicker.circle') },
              { value: 'ellipse', label: t('colorPicker.ellipse') },
            ]}
            onChange={(shape) => change({ circle: shape === 'circle' })}
          />
        ) : (
          <Button
            variant="bare"
            size="icon-sm"
            className="h-[26px] w-[30px] min-h-0 rounded-row bg-sub p-0 text-ink-soft"
            title={t('colorPicker.rotateGradient')}
            aria-label={t('colorPicker.rotateGradient')}
            onClick={() => change({ angle: (g.angle + 630) % 360 })}
          >
            <HistoryIcon size="rail" />
          </Button>
        )}
        <Button
          variant="bare"
          size="icon-sm"
          className="h-[26px] w-[30px] min-h-0 rounded-row bg-sub p-0 text-ink-soft"
          title={t('inspector.flipGradient')}
          aria-label={t('inspector.flipGradient')}
          onClick={() => {
            select(stops.length - 1 - selected)
            change({
              stops: stops
                .slice()
                .reverse()
                .map((stop) => ({ ...stop, position: 100 - stop.position })),
            })
          }}
        >
          <span className="grid">
            <ArrowRightIcon className="-mb-2" size="rail" />
            <ArrowLeftIcon size="rail" />
          </span>
        </Button>
        {actions}
      </div>
      <div className="mt-2 grid grid-cols-[1fr_84px] gap-2.5">
        <div
          className="h-[90px] cursor-crosshair touch-none rounded-row inset-ring inset-ring-line-soft"
          style={{ backgroundImage: gradientCss(g, true) }}
          title={linear ? t('inspector.dragAngle') : t('inspector.dragCenter')}
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            drag(
              e,
              (event) => {
                const x = event.clientX - rect.left,
                  y = event.clientY - rect.top
                if (!linear) return preview({ x: percent((100 * x) / rect.width), y: percent((100 * y) / rect.height) })
                const step = event.shiftKey ? 15 : 1
                const dx = x - rect.width / 2,
                  dy = y - rect.height / 2
                if (Math.hypot(dx, dy) <= 3) return
                return preview({
                  angle: (Math.round((Math.atan2(dx, -dy) * 180) / Math.PI / step) * step + 360) % 360,
                })
              },
              clearPreview,
              true,
            )
          }}
        />
        <div className="flex flex-col justify-center gap-1.5 [&>[data-field]]:flex-none">
          {type !== 'radial' && (
            <NumberField
              prefix={<RotationIcon size="rail" />}
              label={t('inspector.gradientAngle')}
              unit="°"
              value={g.angle}
              min={-360}
              max={360}
              onCommit={(angle) => change({ angle })}
            />
          )}
          {!linear &&
            (['x', 'y'] as const).map((k) => (
              <NumberField
                key={k}
                label={k === 'x' ? t('inspector.centerX') : t('inspector.centerY')}
                prefix={k.toUpperCase()}
                unit="%"
                max={100}
                value={g[k]}
                onCommit={(v) => change({ [k]: v })}
              />
            ))}
        </div>
      </div>
      <div
        ref={ramp}
        className="relative mx-[9px] mt-[18px] mb-3 h-[15px] cursor-copy touch-none rounded-pill inset-ring inset-ring-line-soft"
        style={{
          background:
            gradientCss({ ...g, type: 'linear', angle: 90 }, true) +
            ', repeating-conic-gradient(var(--line) 0 25%,var(--surface) 0 50%) 0 0/10px 10px',
        }}
        title={t('inspector.addStop')}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return
          const rect = e.currentTarget.getBoundingClientRect()
          const position = (x: number) => percent(((x - rect.left) * 100) / rect.width)
          const button = (e.target as Element).closest('button')
          if (!button) {
            focus(put(insertStop(stops, position(e.clientX))))
            return
          }
          const index = Number(button.dataset.index)
          e.preventDefault()
          button.focus({ preventScroll: true })
          let last = stops[index]!.position
          drag(
            e,
            (event) => {
              const next = position(event.clientX)
              if (next === last) return
              last = next
              const moved = place({ ...stops[index]!, position: next }, index)
              focus(moved.at)
              return preview({ stops: moved.next })
            },
            (cancelled) => {
              clearPreview()
              if (cancelled) {
                select(index)
                button.focus({ preventScroll: true })
              }
            },
          )
        }}
      >
        {stops.map((stop, i) => (
          <Pressable
            key={i}
            focus="none"
            data-index={i}
            role="slider"
            aria-label={t('inspector.stopN', { n: i + 1 })}
            aria-valuenow={stop.position}
            aria-valuemin={0}
            aria-valuemax={100}
            className={cn(
              'absolute top-1/2 size-[18px] -translate-x-1/2 -translate-y-1/2 cursor-ew-resize rounded-pill border-[3px] border-solid border-surface shadow-ring focus-visible:outline-2! focus-visible:outline-offset-2 focus-visible:outline-brand!',
              selected === i && 'z-1 ring-2 ring-brand',
            )}
            style={{ left: stop.position + '%', background: stop.color }}
            onFocus={() => select(i)}
            onKeyDown={(e) => {
              if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Delete', 'Backspace'].includes(e.key)) return
              e.stopPropagation()
              e.preventDefault()
              if (e.key === 'Delete' || e.key === 'Backspace') {
                if (!e.repeat) remove(i)
                return
              }
              const step = (e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1)
              let position = stop.position
              nudge(step, (delta) => {
                position = percent(position + delta)
                focus(put({ ...stop, position }, i))
              })
            }}
          />
        ))}
      </div>
      <div className="mb-1.5 flex h-6 items-center justify-between text-label text-ink-soft">
        {t('inspector.stops')}
        <Button
          variant="bare"
          size="icon-sm"
          className={rowAction}
          aria-label={t('inspector.addStop')}
          onClick={() => focus(put(insertStop(stops)))}
        >
          <PlusIcon size="rail" />
        </Button>
      </div>
      <div className="grid gap-1">
        {stops.map((stop, i) => {
          const edit = (patch: Partial<Stop>) => put({ ...stop, ...patch }, i)
          return (
            <div
              key={i}
              onFocus={() => select(i)}
              onPointerDown={() => select(i)}
              className={cn(
                'grid grid-cols-[52px_minmax(0,1fr)_52px_21px] items-center gap-1 py-[3px] [&_[data-field]]:gap-[3px] [&_[data-field]]:px-[5px]',
                selected === i &&
                  '-mx-[3px] rounded-tag bg-paper-deep px-[3px] ring-3 ring-paper-deep [&_[data-field]]:bg-surface',
              )}
            >
              <NumberField
                label={t('inspector.stopPosition')}
                unit="%"
                max={100}
                value={Number(stop.position.toFixed(2))}
                onCommit={(position) => edit({ position })}
              />
              {renderColor(stop, edit)}
              <StopOpacity stop={stop} edit={edit} />
              {stops.length > 1 && (
                <Button
                  variant="bare"
                  size="icon-sm"
                  className={rowAction}
                  aria-label={t('inspector.removeStop')}
                  onClick={() => remove(i)}
                >
                  <MinusIcon size="rail" />
                </Button>
              )}
            </div>
          )
        })}
      </div>
    </>
  )
}
