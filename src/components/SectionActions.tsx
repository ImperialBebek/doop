import { useState, type ReactNode } from 'react'
import { useCanvasLayout } from '../hooks/use-mobile'
import { sectionEntryFrame } from '../../shared/prototype'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { restackMany } from '../../shared/frameStack'
import type { CanvasSection, Frame } from '../../shared/types'
import { chordHint } from '../lib/actions/chords'
import { hasFrameClip } from '../lib/frameClipboard'
import { useT } from '../lib/i18n'
import { isStackLocked, restackFrames, setFramesHidden, setFramesLocked } from '../lib/layerEdits'
import { activePageFrames, pageHtmlReady } from '../lib/pages'
import { copySections, hasSectionClip, pasteIntoSection } from '../lib/sectionClipboard'
import { copySectionLink, copySectionPrototypeLink } from '../lib/sectionLink'
import { contentsOf, fitSection, removeSelectedSections, selectableFrameIds, selectedBranch } from '../lib/sections'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { ChevronRightIcon } from './ui/icons'
import { ActionHint, ActionMenuItem, FrameThumbnailItem } from './ActionMenuItem'
import { ALIGNMENTS, sectionLayout } from './sectionLayout'
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from './ui/context-menu'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from './ui/dropdown-menu'
import { MenuHint } from './ui/menu'

function canPasteIntoSection() {
  try {
    return hasFrameClip() || hasSectionClip()
  } catch {
    return false
  }
}

function SubmenuContent({ children }: { children: ReactNode }) {
  return <DropdownMenuSubContent width="lg">{children}</DropdownMenuSubContent>
}

function menuParts(context: boolean) {
  return {
    Item: context ? ContextMenuItem : DropdownMenuItem,
    Separator: context ? ContextMenuSeparator : DropdownMenuSeparator,
    Sub: context ? ContextMenuSub : DropdownMenuSub,
    Trigger: context ? ContextMenuSubTrigger : DropdownMenuSubTrigger,
    Content: context ? ContextMenuSubContent : SubmenuContent,
  }
}

function SectionSubmenu({
  context,
  label,
  disabled,
  children,
}: {
  context: boolean
  label: string
  disabled?: boolean
  children: ReactNode
}) {
  const layout = useCanvasLayout()
  const [expanded, setExpanded] = useState(false)
  const { Item, Sub, Trigger, Content } = menuParts(context)
  if (layout === 'wide')
    return (
      <Sub>
        <Trigger disabled={disabled}>{label}</Trigger>
        <Content>{children}</Content>
      </Sub>
    )

  return (
    <>
      <Item
        aria-expanded={expanded}
        disabled={disabled}
        onSelect={(event) => {
          event.preventDefault()
          setExpanded(!expanded)
        }}
      >
        {label}
        <ChevronRightIcon size="rail" className={expanded ? 'ml-auto rotate-90' : 'ml-auto'} aria-hidden />
      </Item>
      {expanded && !disabled && (
        <div role="group" aria-label={label} className="ml-3 border-l border-line pl-1" ref={revealGroup}>
          {children}
        </div>
      )}
    </>
  )
}

function revealGroup(group: HTMLDivElement | null) {
  group?.scrollIntoView({ block: 'nearest' })
}

function FrameActions({ context, frames, start }: { context: boolean; frames: Frame[]; start: Frame | null }) {
  const t = useT()
  const { Item, Separator } = menuParts(context)
  const stack = activePageFrames(useStore.getState())
  const ids = frames.filter((f) => !f.hidden && !isStackLocked(f)).map((f) => f.id)
  const hidden = frames.every((f) => f.hidden)
  const locked = frames.every((f) => f.locked)
  const mixedVisibility = !hidden && frames.some((f) => f.hidden)
  const mixedLock = !locked && frames.some((f) => f.locked)
  const count = frames.length
  return (
    <>
      <Item
        disabled={!restackMany(stack, ids, stack.length).length}
        onSelect={() => restackFrames(stack, ids, stack.length)}
      >
        {t('actions.bringToFront')}
      </Item>
      <Item disabled={!restackMany(stack, ids, 0).length} onSelect={() => restackFrames(stack, ids, 0)}>
        {t('actions.sendToBack')}
      </Item>
      <Separator />
      <Item onSelect={() => setFramesHidden(frames, !hidden)}>
        {mixedVisibility
          ? t('stage.hideAllFrames')
          : count === 1
            ? t(hidden ? 'stage.show' : 'stage.hide')
            : t(hidden ? 'stage.showFrames' : 'stage.hideFrames', { count })}
      </Item>
      <Item onSelect={() => setFramesLocked(frames, !locked)}>
        {mixedLock
          ? t('stage.lockAllFrames')
          : count === 1
            ? t(locked ? 'stage.unlock' : 'stage.lock')
            : t(locked ? 'stage.unlockFrames' : 'stage.lockFrames', { count })}
      </Item>
      {start && (
        <>
          <Separator />
          <FrameThumbnailItem frame={start} dropdown={!context} sectionStart />
        </>
      )}
    </>
  )
}

export function SectionActions({
  section,
  rename,
  context = false,
}: {
  section: CanvasSection
  rename: () => void
  context?: boolean
}) {
  const t = useT()
  const editable = useStore(canEditOpenCanvas)
  const inspectorOpen = useStore((s) => s.inspectorOpen)
  const selected = useStore((s) => s.selectedSectionIds)
  const canvas = useStore((s) => s.canvas)
  const pageId = useStore((s) => s.activePageId)
  const ready = useStore((s) => !!s.activePageId && pageHtmlReady(s, s.activePageId))
  if (!selected.includes(section.id)) return null
  const multiple = selected.length > 1
  const contents = contentsOf(section, canvas)
  const { canAlign, canWrap, align } = sectionLayout(contents)
  const branch = multiple ? selectedBranch() : contents
  const parent = contents.parent
  const startId = canvas?.pages?.find((p) => p.id === pageId)?.startFrameId
  const start = ready
    ? sectionEntryFrame(
        branch.frames.filter((f) => !f.hidden && !isCanvasElementHtml(f.html)),
        startId,
      )
    : null
  const ids = selectableFrameIds(branch)
  const { Item, Separator } = menuParts(context)
  return (
    <>
      <Item disabled={!ready} onSelect={() => void copySections()}>
        {t('common.copy')}
        <MenuHint>{chordHint({ mod: true, key: 'c' })}</MenuHint>
      </Item>
      {editable && !multiple && (
        <Item disabled={!ready || !canPasteIntoSection()} onSelect={() => pasteIntoSection(section)}>
          {t('stage.pasteIntoSection')}
        </Item>
      )}
      {editable && <ActionMenuItem dropdown={!context} id="duplicate" disabled={!ready} />}
      {multiple ? (
        editable && <ActionMenuItem dropdown={!context} id="paste-properties" />
      ) : (
        <SectionSubmenu context={context} label={t('stage.copyPasteAs')}>
          <Item onSelect={() => void copySectionLink(section.id)}>
            {t('stage.copyLinkToSection')}
            <ActionHint id="copy-link" />
          </Item>
          <Item disabled={!start} onSelect={() => void copySectionPrototypeLink(section.id)}>
            {t('stage.copySectionPrototypeLink')}
          </Item>
          <Separator />
          <ActionMenuItem dropdown={!context} id="copy-properties" />
          {editable && <ActionMenuItem dropdown={!context} id="paste-properties" />}
        </SectionSubmenu>
      )}

      <Separator />
      {!inspectorOpen && (
        <Item onSelect={() => useStore.getState().openInspector()}>{t('stage.sectionProperties')}</Item>
      )}
      {editable && !multiple && (
        <Item onSelect={rename}>
          {t('stage.sectionRename')}
          <MenuHint>F2</MenuHint>
        </Item>
      )}
      <ActionMenuItem dropdown={!context} id="zoom-selection" label={multiple ? undefined : t('stage.sectionZoom')} />
      {!multiple && parent && (
        <Item onSelect={() => useStore.getState().selectSection(parent.id)}>
          {t('stage.sectionSelectParent')}
          <MenuHint>{chordHint({ shift: true, key: 'Enter' })}</MenuHint>
        </Item>
      )}
      <Item disabled={!ids.length} onSelect={() => useStore.getState().selectMany(ids)}>
        {t('stage.sectionSelect')}
      </Item>

      {editable && (!multiple || branch.frames.length > 0) && (
        <>
          <Separator />
          {!multiple && (
            <>
              <Item disabled={!canWrap} onSelect={() => fitSection(section)}>
                {t('stage.sectionFit')}
              </Item>
              <SectionSubmenu context={context} label={t('stage.alignContents')} disabled={!canAlign}>
                {ALIGNMENTS.map(([direction, label, Icon]) => (
                  <Item key={direction} onSelect={() => align(direction)}>
                    <Icon size="rail" />
                    {t(label)}
                  </Item>
                ))}
              </SectionSubmenu>
            </>
          )}
          {branch.frames.length > 0 && (
            <SectionSubmenu context={context} label={t('stage.sectionFrameActions')} disabled={!ready}>
              <FrameActions context={context} frames={branch.frames} start={multiple ? null : start} />
            </SectionSubmenu>
          )}
        </>
      )}

      {branch.frames.length > 0 && (
        <>
          <Separator />
          <ActionMenuItem
            dropdown={!context}
            id="present"
            label={t(multiple ? 'canvas.presentFromSections' : 'canvas.presentFromSection')}
            disabled={!start}
          />
          <ActionMenuItem dropdown={!context} id="export" disabled={!ready} />
        </>
      )}

      {editable && (
        <>
          <Separator />
          <Item
            tone="danger"
            onSelect={removeSelectedSections}
            title={t(multiple ? 'stage.sectionRemoveMany' : 'stage.sectionRemove')}
          >
            {t(multiple ? 'stage.sectionUngroupMany' : 'stage.sectionUngroup')}
            <MenuHint>⌫</MenuHint>
          </Item>
        </>
      )}
    </>
  )
}
