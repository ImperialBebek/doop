import { memo, useMemo } from 'react'
import type { Frame } from '../../shared/types'
import { canvasPages, framePageId } from '../../shared/pages'
import {
  actionString,
  sectionStartFrame,
  type SectionDestination,
  DEFAULT_PROTO_DURATION,
  defaultBackdrop,
  MAX_OVERLAY_OFFSET,
  MAX_PROTO_DELAY,
  MAX_PROTO_DURATION,
  opensOverlay,
  overlaySettings,
  type Interaction,
  type OverlayPosition,
  type OverlaySettings,
  type ProtoAction,
  type ProtoTransition,
  type ProtoTrigger,
} from '../../shared/prototype'
import { sectionChoices } from '../lib/prototypeSections'
import { useStore } from '../lib/store'
import { pageHtmlReady } from '../lib/pages'
import { tellEditFailed } from '../lib/tellEditFailed'
import { isLayerLocked } from '../lib/layerEdits'
import { elementInteractions, saveInteractions, setFlowStart } from '../lib/prototype'
import { inspectElement } from '../lib/frameBridge'
import { Checkbox } from './ui/checkbox'
import { IconButton } from './ui/icon-button'
import { DelayIcon, DurationIcon, PlusIcon, TrashIcon } from './ui/icons'
import { Switch } from './ui/switch'
import { NumberField, PropertyRow, PropertySection, SelectField, TextField } from './ui/property-field'
import { useT, type PlainMessageKey } from '../lib/i18n'

const TRIGGERS: { value: ProtoTrigger; label: PlainMessageKey }[] = [
  { value: 'click', label: 'inspector.triggerClick' },
  { value: 'hover', label: 'inspector.triggerHover' },
  { value: 'press', label: 'inspector.triggerPress' },
  { value: 'delay', label: 'inspector.triggerDelay' },
  { value: 'key', label: 'inspector.triggerKey' },
]
const ACTIONS: { value: ProtoAction; label: PlainMessageKey }[] = [
  { value: 'navigate', label: 'inspector.actionNavigate' },
  { value: 'overlay', label: 'inspector.actionOverlay' },
  { value: 'swap-overlay', label: 'inspector.actionSwapOverlay' },
  { value: 'back', label: 'inspector.actionBack' },
  { value: 'close-overlay', label: 'inspector.actionCloseOverlay' },
  { value: 'scroll-to', label: 'inspector.actionScrollTo' },
  { value: 'url', label: 'inspector.actionUrl' },
]
const POSITIONS: { value: OverlayPosition; label: PlainMessageKey }[] = [
  { value: 'center', label: 'inspector.positionCenter' },
  { value: 'top-left', label: 'inspector.positionTopLeft' },
  { value: 'top-center', label: 'inspector.positionTopCenter' },
  { value: 'top-right', label: 'inspector.positionTopRight' },
  { value: 'bottom-left', label: 'inspector.positionBottomLeft' },
  { value: 'bottom-center', label: 'inspector.positionBottomCenter' },
  { value: 'bottom-right', label: 'inspector.positionBottomRight' },
  { value: 'anchor', label: 'inspector.positionAnchor' },
]
const TRANSITIONS: { value: ProtoTransition; label: PlainMessageKey }[] = [
  { value: 'instant', label: 'inspector.transitionInstant' },
  { value: 'dissolve', label: 'inspector.transitionDissolve' },
  { value: 'slide-left', label: 'inspector.transitionSlideLeft' },
  { value: 'slide-right', label: 'inspector.transitionSlideRight' },
  { value: 'slide-up', label: 'inspector.transitionSlideUp' },
  { value: 'slide-down', label: 'inspector.transitionSlideDown' },
  { value: 'push-left', label: 'inspector.transitionPushLeft' },
  { value: 'push-right', label: 'inspector.transitionPushRight' },
]

/** The Prototype tab of the element panel: the element's interactions, and
 *  whether its frame starts the page's flow. Every change rewrites the
 *  element's attributes through the frame save path, one undo step each. */
export function InteractionsPanel({ frame, selector }: { frame: Frame; selector: string }) {
  const t = useT()
  const canvas = useStore((s) => s.canvas)
  const list = useMemo(() => elementInteractions(frame.html, selector), [frame.html, selector])
  const locked = isLayerLocked(frame, selector)
  const pages = canvas ? canvasPages(canvas) : []
  const pageId = canvas ? framePageId(canvas, frame) : null
  const page = pages.find((p) => p.id === pageId)
  const targets = useMemo(() => {
    if (!canvas) return []
    const pageNames = new Map(canvasPages(canvas).map((p) => [p.id, p.name]))
    const multiPage = pageNames.size > 1
    return canvas.frames
      .filter((f) => f.id !== frame.id)
      .map((f) => ({
        value: f.id,
        label: multiPage ? `${f.name} · ${pageNames.get(framePageId(canvas, f)) ?? ''}` : f.name,
      }))
  }, [canvas, frame.id])

  function save(next: Interaction[]) {
    const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id) ?? frame
    if (!saveInteractions(live, selector, next)) tellEditFailed(t('inspector.layerNotEditable'), { frameId: frame.id })
  }

  const sectionPages = canvas?.pages
  const sections = useMemo(
    () =>
      sectionPages?.flatMap((page) =>
        sectionChoices(page).map((choice) => ({
          ...choice,
          label: t('inspector.sectionDestination', {
            name: sectionPages.length > 1 ? choice.label + ' · ' + page.name : choice.label,
          }),
        })),
      ) ?? [],
    [sectionPages, t],
  )
  const firstTarget = targets[0]?.value
  function add() {
    if (!list) return
    const action: ProtoAction = firstTarget || sections.length ? 'navigate' : 'back'
    save([
      ...list,
      {
        trigger: 'click',
        action,
        ...(firstTarget ? { target: firstTarget } : { section: sections[0]?.section }),
        transition: 'instant',
        duration: DEFAULT_PROTO_DURATION,
      },
    ])
  }

  return (
    <>
      <PropertySection
        title={t('inspector.interactions')}
        action={
          list &&
          !locked && (
            <IconButton size="sm" aria-label={t('inspector.addInteraction')} onClick={add}>
              <PlusIcon size="rail" />
            </IconButton>
          )
        }
      >
        {!list ? (
          <p className="text-caption text-ink-faint">{t('inspector.scriptMade')}</p>
        ) : list.length === 0 ? (
          <p className="text-caption text-ink-faint">
            {locked ? t('inspector.unlockToAdd') : t('inspector.noInteractions')}
          </p>
        ) : (
          <div className="flex flex-col gap-2.5" data-interactions="">
            {list.map((interaction, index) => (
              <InteractionRow
                key={index}
                index={index}
                interaction={interaction}
                targets={targets}
                sections={sections}
                disabled={locked}
                triggerHeight={() =>
                  inspectElement(frame.id, selector)
                    .then((info) => info?.rect.height ?? 0)
                    .catch(() => 0)
                }
                onChange={(next) => save(list.map((item, i) => (i === index ? next : item)))}
                onRemove={() => save(list.filter((_, i) => i !== index))}
              />
            ))}
          </div>
        )}
      </PropertySection>
      {canvas && page && (
        <PropertySection title={t('inspector.flow')}>
          <PropertyRow label={t('inspector.flowStartRow')}>
            <span className="flex flex-1 items-center justify-between gap-2 text-caption text-ink-soft">
              {page.startFrameId === frame.id ? t('inspector.startsHere') : t('inspector.startFlowHere')}
              <Switch
                size="sm"
                aria-label={t('inspector.startFlowHere')}
                checked={page.startFrameId === frame.id}
                onCheckedChange={(on) => setFlowStart(canvas.id, page.id, on ? frame.id : null)}
              />
            </span>
          </PropertyRow>
        </PropertySection>
      )}
    </>
  )
}

const SectionHint = memo(function SectionHint({ section }: { section: SectionDestination }) {
  const t = useT()
  const missing = useStore(
    (s) => !!s.canvas && pageHtmlReady(s, section.pageId) && !sectionStartFrame(s.canvas, section),
  )
  return (
    <p className={missing ? 'text-caption text-accent-ink' : 'text-caption text-ink-soft'}>
      {t(missing ? 'panels.protoSectionUnavailable' : 'inspector.sectionResume')}
    </p>
  )
})

function InteractionRow({
  index,
  interaction,
  targets,
  sections,
  disabled,
  triggerHeight,
  onChange,
  onRemove,
}: {
  index: number
  interaction: Interaction
  targets: { value: string; label: string }[]
  sections: ReturnType<typeof sectionChoices>
  disabled: boolean
  /** the element's height in design px (0 when unknown), to open an
   *  anchored overlay just below it */
  triggerHeight: () => Promise<number>
  onChange: (next: Interaction) => void
  onRemove: () => void
}) {
  const t = useT()
  const i = interaction
  const n = index + 1
  const triggers = TRIGGERS.map(({ value, label }) => ({ value, label: t(label) }))
  const actions = ACTIONS.map(({ value, label }) => ({ value, label: t(label) }))
  const transitions = TRANSITIONS.map(({ value, label }) => ({ value, label: t(label) }))
  const firstTarget = targets[0]?.value

  function setTrigger(trigger: ProtoTrigger) {
    const { delay: _delay, key: _key, ...rest } = i
    onChange({
      ...rest,
      trigger,
      ...(trigger === 'delay' ? { delay: 1000 } : {}),
      ...(trigger === 'key' ? { key: 'ArrowRight' } : {}),
    })
  }

  function setAction(action: ProtoAction) {
    const { target: _target, section: _section, overlay: _overlay, ...rest } = i
    const leaves = (a: ProtoAction) => a === 'navigate' || opensOverlay(a)
    const target = leaves(action)
      ? leaves(i.action) && i.target
        ? i.target
        : firstTarget
      : action === 'scroll-to'
        ? 'body'
        : action === 'url'
          ? 'https://example.com'
          : undefined
    if (leaves(action) && !target) {
      if (action === 'navigate' && sections[0]) onChange({ ...rest, action, section: sections[0].section })
      return
    }
    /* overlay and swap share their settings: a switch between them keeps them */
    const overlay = opensOverlay(action) ? overlaySettings(i) : undefined
    onChange({ ...rest, action, ...(target ? { target } : {}), ...(overlay ? { overlay } : {}) })
  }

  const settings = opensOverlay(i.action) ? overlaySettings(i) : null
  const setOverlay = (next: OverlaySettings) => onChange({ ...i, overlay: next })

  /* a backdrop left at its position's default follows the new position's
     (a dropdown opens bare); one set by hand stays. Anchoring a fresh
     overlay opens it just below the trigger, as a dropdown does */
  function setPosition(position: OverlayPosition) {
    if (!settings) return
    const backdrop =
      settings.backdrop === defaultBackdrop(settings.position) ? defaultBackdrop(position) : settings.backdrop
    const next = { ...settings, position, backdrop, offset: position === 'anchor' ? settings.offset : { x: 0, y: 0 } }
    if (position !== 'anchor' || settings.position === 'anchor') return setOverlay(next)
    void triggerHeight().then((height) => setOverlay({ ...next, offset: { x: 0, y: Math.round(height) } }))
  }

  const leavesFrame = i.action === 'navigate' || opensOverlay(i.action)
  const positions = POSITIONS.map(({ value, label }) => ({ value, label: t(label) }))
  const canLinkSection = i.action === 'navigate' && (!!i.section || sections.length > 0)
  const targetOptions = canLinkSection ? [...targets, ...sections] : [...targets]
  const destination = i.section ? actionString(i) : i.target
  if (leavesFrame && destination && !targetOptions.some((option) => option.value === destination)) {
    targetOptions.unshift({
      value: destination,
      label: i.section
        ? t('inspector.missingSection', { id: i.section.sectionId })
        : t('inspector.missingFrame', { id: destination }),
    })
  }

  return (
    <fieldset
      disabled={disabled}
      className="flex flex-col rounded-row bg-sub/60 px-2 pt-0.5 pb-2"
      aria-label={t('inspector.interactionN', { n })}
    >
      <PropertyRow label={t('inspector.rowTrigger')}>
        <SelectField
          label={t('inspector.triggerN', { n })}
          value={i.trigger}
          options={triggers}
          onChange={setTrigger}
        />
        <IconButton size="sm" variant="danger" aria-label={t('inspector.removeInteractionN', { n })} onClick={onRemove}>
          <TrashIcon size="rail" />
        </IconButton>
      </PropertyRow>
      {i.trigger === 'delay' && (
        <PropertyRow label={t('inspector.rowAfter')}>
          <NumberField
            label={t('inspector.delayN', { n })}
            prefix={<DelayIcon size="rail" />}
            value={i.delay ?? 0}
            unit="ms"
            max={MAX_PROTO_DELAY}
            onCommit={(delay) => onChange({ ...i, delay: Math.round(delay) })}
          />
        </PropertyRow>
      )}
      {i.trigger === 'key' && (
        <PropertyRow label={t('inspector.rowKey')}>
          <TextField
            label={t('inspector.keyN', { n })}
            value={i.key === ' ' ? 'Space' : (i.key ?? '')}
            placeholder="ArrowRight"
            onCommit={(key) => key.trim() && onChange({ ...i, key: key.trim() === 'Space' ? ' ' : key.trim() })}
          />
        </PropertyRow>
      )}
      <PropertyRow label={t('inspector.rowAction')}>
        <SelectField label={t('inspector.actionN', { n })} value={i.action} options={actions} onChange={setAction} />
      </PropertyRow>
      {leavesFrame && (
        <PropertyRow label={t(canLinkSection ? 'inspector.rowDestination' : 'inspector.rowFrame')}>
          {targetOptions.length ? (
            <SelectField
              label={t(canLinkSection ? 'inspector.destinationN' : 'inspector.targetFrameN', { n })}
              value={destination ?? ''}
              options={targetOptions}
              onChange={(value) => {
                const section = sections.find((option) => option.value === value)?.section
                onChange({ ...i, section, target: section ? undefined : value })
              }}
            />
          ) : (
            <span className="text-caption text-ink-faint">{t('inspector.addAnotherFrame')}</span>
          )}
        </PropertyRow>
      )}
      {i.section && <SectionHint section={i.section} />}
      {i.action === 'scroll-to' && (
        <PropertyRow label={t('inspector.rowElement')}>
          <TextField
            label={t('inspector.scrollTargetN', { n })}
            value={i.target ?? ''}
            placeholder="#pricing"
            onCommit={(target) => target.trim() && onChange({ ...i, target: target.trim() })}
          />
        </PropertyRow>
      )}
      {i.action === 'url' && (
        <PropertyRow label={t('inspector.rowUrl')}>
          <TextField
            label={t('inspector.linkN', { n })}
            value={i.target ?? ''}
            placeholder="https://"
            onCommit={(target) => /^https?:\/\/\S+$/i.test(target.trim()) && onChange({ ...i, target: target.trim() })}
          />
        </PropertyRow>
      )}
      {settings && (
        <PropertyRow label={t('inspector.rowPosition')}>
          <SelectField
            label={t('inspector.positionN', { n })}
            value={settings.position}
            options={positions}
            onChange={setPosition}
          />
        </PropertyRow>
      )}
      {settings?.position === 'anchor' && (
        <PropertyRow label={t('inspector.rowOffset')}>
          <NumberField
            label={t('inspector.offsetXN', { n })}
            prefix="X"
            value={settings.offset.x}
            /* no unit: two fields share the row, and design px go without saying */
            unit=""
            min={-MAX_OVERLAY_OFFSET}
            max={MAX_OVERLAY_OFFSET}
            onCommit={(x) => setOverlay({ ...settings, offset: { ...settings.offset, x: Math.round(x) } })}
          />
          <NumberField
            label={t('inspector.offsetYN', { n })}
            prefix="Y"
            value={settings.offset.y}
            /* no unit: two fields share the row, and design px go without saying */
            unit=""
            min={-MAX_OVERLAY_OFFSET}
            max={MAX_OVERLAY_OFFSET}
            onCommit={(y) => setOverlay({ ...settings, offset: { ...settings.offset, y: Math.round(y) } })}
          />
        </PropertyRow>
      )}
      {settings && (
        <PropertyRow label={t('inspector.rowOutside')}>
          <div className="flex flex-1 flex-col gap-1.5 py-1">
            <OverlayCheck
              label={t('inspector.closeOutside')}
              aria={t('inspector.closeOutsideN', { n })}
              checked={settings.closeOutside}
              onChange={(closeOutside) => setOverlay({ ...settings, closeOutside })}
            />
            <OverlayCheck
              label={t('inspector.backdrop')}
              aria={t('inspector.backdropN', { n })}
              checked={settings.backdrop}
              onChange={(backdrop) => setOverlay({ ...settings, backdrop })}
            />
          </div>
        </PropertyRow>
      )}
      {leavesFrame && (
        <PropertyRow label={t('inspector.rowMotion')}>
          <SelectField
            label={t('inspector.transitionN', { n })}
            value={i.transition}
            options={transitions}
            onChange={(transition) => onChange({ ...i, transition })}
          />
          {i.transition !== 'instant' && (
            <NumberField
              label={t('inspector.durationN', { n })}
              prefix={<DurationIcon size="rail" />}
              className="max-w-[88px]"
              value={i.duration}
              unit="ms"
              max={MAX_PROTO_DURATION}
              onCommit={(duration) => onChange({ ...i, duration: Math.round(duration) })}
            />
          )}
        </PropertyRow>
      )}
    </fieldset>
  )
}

function OverlayCheck({
  label,
  aria,
  checked,
  onChange,
}: {
  label: string
  aria: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className="relative flex cursor-pointer items-center gap-2 text-caption text-ink-soft">
      <Checkbox aria-label={aria} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}
