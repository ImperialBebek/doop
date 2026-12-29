import { useShallow } from 'zustand/react/shallow'
import { useStore as useDraftStore } from 'zustand'
import { isElementId } from '../../shared/elementId'
import { observePartField } from '../../shared/partFields'
import {
  discardProperty,
  draftKey,
  partDraftKey,
  partFieldGesture,
  slotTextGesture,
  draftSlotHtml,
  slotDraftKey,
  propertyGesture,
  saveInstanceChange,
  saveProperty,
} from '../lib/propertyEdits'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  activeComponents,
  choiceDefault,
  isDeleted,
  isHollow,
  type ComponentProp,
  type WireComponentDef,
} from '../../shared/components'
import type { PropertyEdit } from '../../shared/componentRuntime'
import type { Frame } from '../../shared/types'
import { api } from '../lib/api'
import { trackComponentInteraction } from '../lib/componentEvents'
import { editorSession } from '../lib/editorSession'
import {
  changeInstance,
  goToMain,
  exposeOnMain,
  bindingDefaults,
  browserPropertyTemplate,
  slotDefault,
  isOuterInstance,
  simplePropertyTarget,
  instanceResetTarget,
  restoreDeletedComponent,
  templateValue,
  type ComponentContext,
} from '../lib/components'
import { useT } from '../lib/i18n'
import { isLayerLocked } from '../lib/layerEdits'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { ComponentIcon, InstanceIcon, HistoryIcon, UnlinkIcon } from './ui/icons'
import { ImagePicker } from './ImageFill'
import { PropertyRow, SelectField, TextField } from './ui/property-field'
import { Switch } from './ui/switch'
import { Textarea } from './ui/textarea'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/** The Design panel's head when the selection belongs to a component. */
export function ComponentSection({ frame, context }: { frame: Frame; context: ComponentContext | null }) {
  if (!context) return <SlotDraftRecovery frameId={frame.id} />
  return (
    <section data-slot="component-section" className="flex flex-col border-b border-line-soft px-3 pt-3 pb-2.5">
      {(context.kind === 'main' || isDeleted(context.def)) && (
        <>
          <ComponentHeader context={context} />
          <SlotDraftRecovery frameId={frame.id} />
        </>
      )}
      {context.kind === 'main' ? (
        <MainControls key={context.def.id} frame={frame} context={context} />
      ) : isDeleted(context.def) ? (
        <DeletedInstanceControls frame={frame} context={context} />
      ) : (
        <InstanceControls frame={frame} context={context} />
      )}
    </section>
  )
}

function ComponentHeader({ context, children }: { context: ComponentContext; children?: ReactNode }) {
  const t = useT()
  return (
    <header className="mb-[5px] flex min-h-5 min-w-0 items-center gap-1.5 text-body font-medium text-ink">
      {context.kind === 'main' ? (
        <ComponentIcon size="rail" className="flex-none text-brand" data-component-icon="main" />
      ) : (
        <InstanceIcon size="rail" className="flex-none text-brand" data-component-icon="instance" />
      )}
      <span className="truncate">{context.def.name}</span>
      <span className="ml-auto flex-none text-caption font-normal text-ink-faint">
        {context.kind === 'main' ? t('components.main') : t('components.instance')}
      </span>
      {children}
    </header>
  )
}

export function ResetPropertyButton({
  name,
  disabled,
  preserveFocus = false,
  onReset,
}: {
  name: string
  disabled: boolean
  /** Inline fields reset their own draft. Style resets must let the active input blur. */
  preserveFocus?: boolean
  onReset: () => void
}) {
  const t = useT()
  return (
    <IconButton
      size="sm"
      className="self-center"
      aria-label={t('components.resetProperty') + ' ' + name}
      disabled={disabled}
      onMouseDown={preserveFocus ? (e) => e.preventDefault() : undefined}
      onClick={onReset}
    >
      <HistoryIcon size="rail" />
    </IconButton>
  )
}

/** An instance whose component was deleted: it keeps its look and follows nothing, until the
 *  component is restored (every instance is linked again) or this one is detached. */
function DeletedInstanceControls({
  frame,
  context,
}: {
  frame: Frame
  context: Extract<ComponentContext, { kind: 'instance' }>
}) {
  const { def, instanceId, rootSelector } = context
  const t = useT()
  const canEdit = useStore(canEditOpenCanvas)
  const locked = isLayerLocked(frame, rootSelector)
  return (
    <div data-slot="deleted-component" className="flex flex-col gap-2">
      <p className="text-caption font-medium text-ink">{t('components.mainDeleted')}</p>
      <p className="text-caption text-ink-soft">{t('components.mainDeletedHint')}</p>
      {canEdit && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" onClick={() => void restoreDeletedComponent(def)}>
            {t('components.restoreComponent')}
          </Button>
          <IconButton
            size="sm"
            aria-label={t('components.detach')}
            disabled={locked}
            onClick={() => {
              const current = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
              if (current) void changeInstance(current, { instanceId, detach: true })
            }}
          >
            <UnlinkIcon />
          </IconButton>
        </div>
      )}
    </div>
  )
}

function InstanceControls({
  frame,
  context,
}: {
  frame: Frame
  context: Extract<ComponentContext, { kind: 'instance' }>
}) {
  const { def, instanceId, isRoot, rootSelector, selector } = context
  const writer = useStore((s) => s.canvas?.propertyWriter)
  const defs = useStore((s) => s.canvas?.components)
  const target = useMemo(
    () => (writer && defs ? simplePropertyTarget(frame.html, defs, instanceId) : undefined),
    [writer, frame.html, defs, instanceId],
  )
  const canEdit = useStore(canEditOpenCanvas)
  const defaults = useMemo(() => (writer ? bindingDefaults(def) : undefined), [writer, def])
  const activeSlot =
    canEdit && writer && defs && context.part && context.slot && isOuterInstance(frame.html, def, instanceId)
      ? slotDraftKey(frame.id, instanceId, context.part)
      : undefined
  const locked = !canEdit || isLayerLocked(frame, selector)
  const t = useT()
  return (
    <>
      <ComponentHeader context={context}>
        {writer && (
          <div className="flex shrink-0">
            <IconButton size="sm" aria-label={t('components.goToMain')} onClick={() => goToMain(def)}>
              <ComponentIcon />
            </IconButton>
            {canEdit && isOuterInstance(frame.html, def, instanceId) && (
              <IconButton
                size="sm"
                aria-label={t('components.detach')}
                disabled={locked}
                onClick={() =>
                  void saveInstanceChange(frame, writer, {
                    type: 'detach-component-instance',
                    componentId: def.id,
                    revision: def.rev,
                    instanceId,
                  })
                }
              >
                <UnlinkIcon />
              </IconButton>
            )}
          </div>
        )}
      </ComponentHeader>
      {!isRoot && (
        <Button
          size="inline"
          variant="link"
          className="self-start"
          onClick={() => {
            trackComponentInteraction('select_instance')
            useStore.getState().setSelectedElement({ frameId: frame.id, selector: rootSelector })
          }}
        >
          {t('components.selectInstance')}
        </Button>
      )}
      {isRoot &&
        canEdit &&
        writer &&
        defs &&
        target?.parent &&
        !target.configured &&
        !target.parent.slotName &&
        !def.slots.length && (
          <SwapField
            key={JSON.stringify([frame.canvasId, frame.id, instanceId, def.id])}
            frame={frame}
            writer={writer}
            defs={defs}
            context={context}
            parent={target.parent}
            locked={locked}
          />
        )}
      {canEdit && writer && context.part && (
        <PartText
          key={JSON.stringify([frame.canvasId, frame.id, instanceId, def.id, context.part])}
          frame={frame}
          writer={writer}
          context={context}
          part={context.part}
          target={target}
          locked={locked}
        />
      )}
      <SlotDraftRecovery frameId={frame.id} except={activeSlot} />
      {activeSlot && writer && defs && context.part && (
        <SlotReplacement
          key={slotDraftKey(frame.id, instanceId, context.part)}
          frame={frame}
          writer={writer}
          defs={defs}
          def={def}
          instanceId={instanceId}
          part={context.part}
          locked={locked}
        />
      )}
      {writer && context.part && (
        <StyleDrafts frameId={frame.id} instanceId={instanceId} part={context.part} locked={locked} />
      )}
      {def.props.map((prop) => (
        <PropField
          key={JSON.stringify([frame.canvasId, frame.id, def.id, instanceId, prop.name])}
          frame={frame}
          context={context}
          writer={writer}
          target={target}
          bindingDefault={defaults?.get(prop.name)}
          prop={prop}
          locked={locked}
        />
      ))}
    </>
  )
}

// A live edit can remove the slot or its whole owner. Keep a copy and
// discard action reachable from the frame and from other selections.
export function SlotDraftRecovery({ frameId, except }: { frameId: string; except?: string }) {
  const t = useT()
  const drafts = useDraftStore(
    editorSession().propertyDrafts,
    useShallow((s) =>
      Object.keys(s).filter((key) => {
        const item = s[key]!
        return (
          key !== except &&
          item.command.frameId === frameId &&
          item.command.type === 'edit-component-overrides' &&
          item.state !== 'saving'
        )
      }),
    ),
  )
  return drafts.map((key) => (
    <div data-slot="slot-draft-recovery" className="flex flex-col gap-1 py-2" key={key}>
      <SlotDraftCopy draftKey={key} />
      <Button className="self-start" variant="link" size="inline" onClick={() => discardProperty(key)}>
        {t('components.discardDraft')}
      </Button>
    </div>
  ))
}
function SlotDraftCopy({ draftKey }: { draftKey: string }) {
  const t = useT()
  const command = useDraftStore(editorSession().propertyDrafts, (s) => s[draftKey]?.command)
  if (command?.type !== 'edit-component-overrides') return null
  const part = Object.keys(command.changes.parts)[0]!
  return (
    <label className="flex flex-col gap-1 text-caption text-ink-soft">
      {t('components.slotHtml')} · {part}
      <Textarea
        variant="code"
        className="rounded-row"
        rows={3}
        readOnly
        value={command.changes.parts[part]?.slot ?? ''}
        onFocus={(e) => e.currentTarget.select()}
      />
    </label>
  )
}
function SlotReplacement({
  frame,
  writer,
  defs,
  def,
  instanceId,
  part,
  locked,
}: {
  frame: Frame
  writer: 'actor' | 'server'
  defs: WireComponentDef[]
  def: WireComponentDef
  instanceId: string
  part: string
  locked: boolean
}) {
  const t = useT()
  const key = slotDraftKey(frame.id, instanceId, part)
  const draft = useDraftStore(editorSession().propertyDrafts, (s) => s[key])
  const command = draft?.command.type === 'edit-component-overrides' ? draft.command : undefined
  const [open, setOpen] = useState(!!command)
  if (!open && !command)
    return (
      <Button size="inline" variant="link" className="self-start" disabled={locked} onClick={() => setOpen(true)}>
        {t('components.replaceSlotHtml')}
      </Button>
    )
  return (
    <div className="flex flex-col gap-2">
      <span className="text-caption text-ink-soft">{t('components.replaceSlotHint')}</span>
      <Textarea
        aria-label={t('components.slotHtml')}
        variant="code"
        className="rounded-row"
        rows={4}
        spellCheck={false}
        value={command?.changes.parts[part]?.slot ?? ''}
        disabled={locked || draft?.state === 'saving'}
        readOnly={!!draft && draft.state !== 'editing'}
        onChange={(e) => draftSlotHtml(frame, writer, defs, def, instanceId, part, e.currentTarget.value)}
      />
      {(!draft || draft.state === 'editing') && (
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={locked || !command}
            onClick={() => {
              if (command) {
                setOpen(false)
                void saveProperty(command)
              }
            }}
          >
            {t('components.replaceSlot')}
          </Button>
          <Button
            size="inline"
            variant="link"
            onClick={() => {
              discardProperty(key)
              setOpen(false)
            }}
          >
            {t('common.cancel')}
          </Button>
        </div>
      )}
      <DraftNotice draftId={key} locked={locked} />
    </div>
  )
}

function PartText({
  frame,
  writer,
  context,
  part,
  target,
  locked,
}: {
  frame: Frame
  writer: 'server' | 'actor'
  context: Extract<ComponentContext, { kind: 'instance' }>
  part: string
  target: ReturnType<typeof simplePropertyTarget>
  locked: boolean
}) {
  const t = useT()
  const { def, instanceId, localPart } = context
  const slotName = context.slot?.name
  const template = useMemo(() => (slotName ? undefined : browserPropertyTemplate(def)), [def, slotName])
  const observed = target ? observePartField(template, part, 'text', localPart) : undefined
  const defaultText = useMemo(() => (slotName ? slotDefault(def, part, slotName) : undefined), [def, part, slotName])
  const slot =
    target && !target.parent && defaultText !== undefined && context.slot?.value !== undefined
      ? context.slot
      : undefined
  const fallback = defaultText ?? template?.field(part, 'text')?.value
  const current = slot?.value ?? observed?.expectedValue
  const overridden = slot ? slot.value !== defaultText : observed?.expected.kind === 'literal'
  const key = partDraftKey(frame.id, instanceId, part, 'text')
  const draft = useDraftStore(editorSession().propertyDrafts, (s) => s[key])
  // The input owns uncommitted typing. Keep its original observation
  // mounted across a live update, even if the new template has no field.
  const [editing, setEditing] = useState<{ initial: string; save: ReturnType<typeof begin> } | null>(null)
  if (!draft && !editing && (current == null || /[\r\n]/.test(current))) return null
  function begin() {
    if (slot && defaultText !== undefined) {
      const save = slotTextGesture(frame, writer, {
        componentId: def.id,
        revision: def.rev,
        instanceId,
        part,
        slotName: slot.name,
        expectedText: slot.value!,
      })
      return (value: string | null) => save(value ?? defaultText)
    }
    const save =
      observed &&
      partFieldGesture(frame, writer, {
        ...(target?.parent && { parent: target.parent }),
        componentId: def.id,
        revision: def.rev,
        instanceId,
        part,
        field: 'text',
        ...observed,
      })
    // Equal-to-template local overrides are pruned on compaction. Capture the
    // original template along with the assignment when the user starts typing.
    return (value: string | null) =>
      save?.(value === null || value === fallback ? { kind: 'inherit' } : { kind: 'literal', value })
  }
  const next = draft?.command.type !== 'edit-component-overrides' ? draft?.command.next : undefined
  const shown = typeof next === 'string' ? next : next ? (next.kind === 'literal' ? next.value : fallback) : current
  const label = t(
    (draft ? draft.command.type === 'set-component-slot-text' : slot) ? 'components.slotText' : 'components.partText',
  )
  return (
    <>
      <PropertyRow label={label}>
        <TextField
          key={draft?.command.requestId ?? 'edit'}
          label={label}
          className="font-sans"
          value={editing?.initial ?? shown ?? ''}
          disabled={locked || draft?.state === 'saving'}
          readOnly={!!draft}
          onEditStart={() => {
            if (!draft) setEditing({ initial: shown ?? '', save: begin() })
          }}
          onCommit={(value) => void editing?.save(value)}
          onEditEnd={() => setEditing(null)}
        />
        {!draft && overridden && (
          <ResetPropertyButton
            preserveFocus
            name={label}
            disabled={locked}
            onReset={() => {
              setEditing(null)
              void (editing?.save ?? begin())(null)
            }}
          />
        )}
      </PropertyRow>
      <DraftNotice draftId={key} locked={locked} />
    </>
  )
}

function SwapField({
  frame,
  writer,
  defs,
  context,
  parent,
  locked,
}: {
  frame: Frame
  writer: 'server' | 'actor'
  defs: WireComponentDef[]
  context: Extract<ComponentContext, { kind: 'instance' }>
  parent: NonNullable<PropertyEdit['parent']>
  locked: boolean
}) {
  const t = useT()
  const { def, instanceId } = context
  const [pending, setPending] = useState<{ name: string; apply: () => void } | null>(null)
  const options = useMemo(() => {
    const ancestors = new Set([parent, ...(parent.through ?? [])].map((step) => step.componentId))
    return activeComponents(defs)
      .filter((item) => !item.slots.length && !isHollow(item) && !ancestors.has(item.id))
      .map(({ id, name }) => ({ value: id, label: name }))
  }, [defs, parent])
  // Freeze both definitions and the assignment before opening the picker.
  // A collaborator may change the frame while the dialog is visible.
  const gesture = useRef<((id: string) => void) | null>(null)
  const begin = () => {
    const session = editorSession()
    const target = instanceResetTarget(frame.html, defs, instanceId)
    return (id: string) => {
      const incoming = defs.find((item) => item.id === id)
      if (!incoming || incoming.id === def.id || session.disposed || !target?.parent) return
      const change = {
        instanceId,
        componentId: def.id,
        revision: def.rev,
        parent: target.parent,
        expectedInstance: target.expectedInstance,
        replacement: { componentId: incoming.id, revision: incoming.rev },
      }
      const apply = () => {
        if (!session.disposed) void saveInstanceChange(frame, writer, change)
      }
      if (target.expectedInstance === '{}') apply()
      else setPending({ name: incoming.name, apply })
    }
  }
  if (options.length < 2) return null
  return (
    <PropertyRow label={t('components.swap')}>
      <SelectField
        label={t('components.swap')}
        value={def.id}
        options={options}
        disabled={locked}
        onEditStart={() => {
          gesture.current = begin()
        }}
        onChange={(value) => {
          const choose = gesture.current ?? begin()
          gesture.current = null
          choose(value)
        }}
      />
      <ConfirmDialog
        open={!!pending}
        onOpenChange={(open) => !open && setPending(null)}
        title={t('components.swapTitle', { name: pending?.name ?? '' })}
        description={t('components.swapHint')}
        confirmLabel={t('components.swap')}
        onConfirm={() => pending?.apply()}
      />
    </PropertyRow>
  )
}

function PropField({
  frame,
  context,
  writer,
  target,
  bindingDefault,
  prop,
  locked,
}: {
  frame: Frame
  context: Extract<ComponentContext, { kind: 'instance' }>
  writer?: 'actor' | 'server'
  target: ReturnType<typeof simplePropertyTarget>
  bindingDefault?: string | null
  prop: ComponentProp
  locked: boolean
}) {
  const { def, instanceId } = context
  const configured = target?.configured
  const parentValue = configured?.defaults[prop.name]
  const value = configured?.inherited.includes(prop.name) ? undefined : context.props[prop.name]
  const observed = choiceDefault(prop, value) ?? bindingDefault
  const guarded = target && isElementId(instanceId) && observed !== undefined
  const fallback =
    parentValue ??
    prop.default ??
    (observed !== undefined ? (observed ?? '') : prop.type === 'boolean' ? 'true' : templateValue(def, prop.name))
  const key = draftKey(frame.id, instanceId, prop.name)
  const draft = useDraftStore(editorSession().propertyDrafts, (s) => s[key])
  // Keep the field mounted if an older edit stamps a part on this root
  // while the user is typing. Never downgrade a gesture already started.
  const begin = () => {
    if (guarded && writer)
      return propertyGesture(
        frame,
        writer,
        def.id,
        def.rev,
        instanceId,
        prop.name,
        value,
        parentValue ?? prop.default ?? observed,
        target.parent,
      )
    if (writer) return () => undefined
    return (text: string | null) => {
      const current = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
      if (!current || text === null || isLayerLocked(current, context.selector)) return
      return changeInstance(frame, { instanceId, props: { [prop.name]: text } })
    }
  }
  const next = draft?.command.type === 'set-component-property' ? draft.command.next : undefined
  const shown = next ? (next.kind === 'literal' ? next.value : fallback) : (value ?? fallback)
  return (
    <>
      <PropertyRow label={prop.name}>
        <PropControl
          key={draft?.command.requestId ?? 'edit'}
          canvasId={frame.canvasId}
          prop={prop}
          shown={shown}
          disabled={locked || (!!writer && !guarded && !draft) || draft?.state === 'saving'}
          readOnly={!!draft}
          begin={begin}
        />
        {guarded && !draft && value !== undefined && (
          <ResetPropertyButton preserveFocus name={prop.name} disabled={locked} onReset={() => void begin()(null)} />
        )}
      </PropertyRow>
      <DraftNotice draftId={key} locked={locked} />
    </>
  )
}

function StyleDrafts({
  frameId,
  instanceId,
  part,
  locked,
}: {
  frameId: string
  instanceId: string
  part: string
  locked: boolean
}) {
  const ids = useDraftStore(
    editorSession().propertyDrafts,
    useShallow((s) =>
      Object.keys(s).filter((key) => {
        const { command, state } = s[key]!
        return (
          state !== 'saving' &&
          'field' in command &&
          command.field !== 'text' &&
          command.frameId === frameId &&
          command.instanceId === instanceId &&
          command.part === part
        )
      }),
    ),
  )
  return ids.map((id) => <DraftNotice key={id} draftId={id} locked={locked} />)
}

export function DraftNotice({ draftId, locked }: { draftId: string; locked: boolean }) {
  const draft = useDraftStore(editorSession().propertyDrafts, (s) => s[draftId])
  const t = useT()
  if (!draft || draft.state === 'saving' || draft.state === 'editing') return null
  return (
    <div role="status" className="flex flex-col gap-1 text-caption text-ink-soft">
      {'field' in draft.command && draft.command.field !== 'text' && (
        <code>
          {draft.command.field.style} ·{' '}
          {draft.command.next.kind === 'literal' ? draft.command.next.value : t('components.resetProperty')}
        </code>
      )}
      {draft.group && <span>{t('components.draftFields', { count: draft.group.length })}</span>}
      <span>{t(draft.state === 'conflict' ? 'components.propertyChanged' : 'components.changeFailed')}</span>
      <div className="flex gap-2">
        {draft.state === 'retry' && (
          <Button
            size="inline"
            variant="link"
            disabled={locked}
            onClick={() => void saveProperty(draft.command, draft.priority)}
          >
            {t('common.retry')}
          </Button>
        )}
        <Button size="inline" variant="link" onClick={() => discardProperty(draftId)}>
          {t('components.discardDraft')}
        </Button>
      </div>
    </div>
  )
}

function PropControl({
  canvasId,
  prop,
  shown,
  disabled,
  readOnly,
  begin,
}: {
  canvasId: string
  prop: ComponentProp
  shown: string
  disabled: boolean
  readOnly: boolean
  begin: () => ReturnType<typeof propertyGesture>
}) {
  const gesture = useRef<ReturnType<typeof propertyGesture> | null>(null)
  const onEditStart = () => {
    gesture.current = begin()
  }
  const onChange = (text: string) => {
    const save = gesture.current ?? begin()
    gesture.current = null
    void save(text)
  }
  switch (prop.type) {
    case 'boolean':
      return (
        <Switch
          size="sm"
          className="my-auto"
          disabled={disabled || readOnly}
          onPointerDown={onEditStart}
          checked={shown !== 'false'}
          onCheckedChange={(checked) => onChange(checked ? 'true' : 'false')}
          aria-label={prop.name}
        />
      )
    case 'enum':
      return (
        <SelectField
          onEditStart={onEditStart}
          label={prop.name}
          value={shown}
          disabled={disabled || readOnly}
          options={(prop.options ?? []).map((option) => ({ value: option, label: option }))}
          onChange={onChange}
        />
      )
    case 'image':
      return (
        <ImagePicker
          canvasId={canvasId}
          src={shown}
          label={prop.name}
          disabled={disabled || readOnly}
          className="h-[26px] min-w-0 flex-1 gap-1.5 rounded-row px-[3px] text-caption"
          onPick={async (resolve) => {
            // Snapshot the original binding before upload or URL validation.
            // A live update can arrive before the resolver returns.
            const session = editorSession()
            const save = begin()
            const url = await resolve()
            if (!session.disposed && url !== shown) void save(url)
          }}
          onClear={() => onChange('')}
        />
      )
    case 'text':
    case 'link':
      return (
        <TextField
          label={prop.name}
          value={shown}
          disabled={disabled}
          readOnly={readOnly}
          onEditStart={onEditStart}
          className={prop.type === 'text' ? 'font-sans' : undefined}
          placeholder={prop.type === 'link' ? 'https://…' : undefined}
          onCommit={onChange}
        />
      )
  }
}

function MainControls({ frame, context }: { frame: Frame; context: Extract<ComponentContext, { kind: 'main' }> }) {
  const { def, isRoot, selector } = context
  const t = useT()
  const locked = isLayerLocked(frame, selector)
  const [description, setDescription] = useState(def.description)
  /* a collaborator's or agent's change to the description takes the field
     over, so a blur here never writes the older text back over it */
  const [seen, setSeen] = useState(def.description)
  if (seen !== def.description) {
    setSeen(def.description)
    setDescription(def.description)
  }
  const save = () => {
    if (description === def.description) return
    trackComponentInteraction('edit_description')
    api.updateComponent(frame.canvasId, def.id, { description }).catch((error: unknown) =>
      tellEditFailed(t('components.descriptionFailed'), {
        error,
        canvasId: frame.canvasId,
        says: t('components.descriptionFailed'),
      }),
    )
  }
  return (
    <div className="flex flex-col gap-2.5">
      <Textarea
        value={description}
        placeholder={t('components.descriptionPlaceholder')}
        aria-label={t('components.descriptionAria')}
        rows={2}
        onChange={(event) => setDescription(event.target.value)}
        onBlur={save}
      />
      {def.props.length > 0 && (
        <p className="text-caption text-ink-soft">
          {t('components.propsLabel')}{' '}
          <span className="font-mono text-ink">{def.props.map((prop) => prop.name).join(', ')}</span>
        </p>
      )}
      {!isRoot && (
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" disabled={locked} onClick={() => exposeOnMain(frame, selector, DOOP_ATTR.prop)}>
            {t('components.makeProp')}
          </Button>
          <Button size="sm" disabled={locked} onClick={() => exposeOnMain(frame, selector, DOOP_ATTR.slot)}>
            {t('components.makeSlot')}
          </Button>
        </div>
      )}
    </div>
  )
}
