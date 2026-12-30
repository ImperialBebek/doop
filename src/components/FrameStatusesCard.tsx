import { useState } from 'react'
import {
  FRAME_STATUS_CATEGORIES,
  MAX_FRAME_STATUSES,
  MAX_FRAME_STATUS_NAME,
  parseFrameStatuses,
  type FrameStatus,
  type FrameStatusCategory,
} from '../../shared/frameStatuses'
import type { WorkspaceDetail } from '../../shared/types'
import { api } from '../lib/api'
import { posthog } from '../lib/posthog'
import type { Changes } from '../lib/queries'
import { useT, type PlainMessageKey } from '../lib/i18n'
import { addToCategory, moveInCategory, newStatusId, patchStatus, removeStatus } from '../lib/frameStatusList'
import { CATEGORY_LABEL, StatusDot } from './FrameApproval'
import { Button } from './ui/button'
import { CardHeader, CardDescription, CardTitle, SettingsCard } from './ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'
import { IconButton } from './ui/icon-button'
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TrashIcon } from './ui/icons'
import { Input } from './ui/input'
import { Pressable } from './ui/pressable'

/** The colours a status can wear: the palette's neutrals, status colours and brand. */
const SWATCHES = ['#9c9b99', '#6366f1', '#8b5cf6', '#d97706', '#e11d48', '#16a34a', '#0d9488', '#0177d3']

const CATEGORY_MEANING: Record<FrameStatusCategory, PlainMessageKey> = {
  draft: 'workspace.statusesDraftMeaning',
  review: 'workspace.statusesReviewMeaning',
  approved: 'workspace.statusesApprovedMeaning',
  done: 'workspace.statusesDoneMeaning',
}

/** An edited copy of a list that also changes underneath: the list as last
 *  saved comes from the details, or from our own save's answer, which lands
 *  before the details are fetched again. Fresh details (another admin's change,
 *  our reload) replace the copy unless it is being edited. */
function useEditedCopy<T>(incoming: T) {
  const [draft, setDraft] = useState(incoming)
  const [saved, setSaved] = useState(incoming)
  const [seen, setSeen] = useState(incoming)
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved)
  if (incoming !== seen) {
    setSeen(incoming)
    setSaved(incoming)
    if (!dirty) setDraft(incoming)
  }
  return {
    draft,
    dirty,
    edit: (change: (current: T) => T) => setDraft(change),
    discard: () => setDraft(saved),
    /** the server's answer to a save: both the copy and the saved list */
    commit: (value: T) => {
      setDraft(value)
      setSaved(value)
    },
  }
}

/** Workspace → General → Frame statuses: the statuses its canvases' frames
 *  move through, grouped by their fixed categories. Admins edit; members read. */
export function FrameStatusesCard({ ws, admin, change }: { ws: WorkspaceDetail; admin: boolean; change: Changes }) {
  const t = useT()
  const list = useEditedCopy<readonly FrameStatus[]>(ws.frameStatuses)
  const busy = change.isPending
  const problem = list.dirty ? parseFrameStatuses(list.draft) : undefined
  const error = typeof problem === 'string' ? problem : undefined

  function add(category: FrameStatusCategory) {
    const status = { id: newStatusId(), name: t('workspace.statusesNewName'), color: SWATCHES[1]!, category }
    list.edit((current) => addToCategory(current, status))
  }

  const save = (statuses: readonly FrameStatus[] | null) =>
    change.mutate({
      failed: t('workspace.statusesFailed'),
      write: async () => {
        const summary = await api.setWorkspaceFrameStatuses(ws.id, statuses)
        posthog.capture('workspace_frame_statuses_changed', {
          count: summary.frameStatuses.length,
          custom: summary.frameStatusesCustom,
        })
        list.commit(summary.frameStatuses)
        return t('workspace.statusesSaved')
      },
    })

  return (
    <SettingsCard>
      <CardHeader>
        <CardTitle>{t('workspace.statusesTitle')}</CardTitle>
        <CardDescription>{t('workspace.statusesDescription')}</CardDescription>
      </CardHeader>
      {FRAME_STATUS_CATEGORIES.map((category) => {
        const items = list.draft.filter((s) => s.category === category)
        return (
          <section
            key={category}
            className="border-b border-line-soft px-4 py-3 last:border-b-0 sm:px-[22px]"
            aria-label={t(CATEGORY_LABEL[category])}
          >
            <div className="mb-2 flex items-baseline gap-2">
              <span className="text-label font-medium text-ink">{t(CATEGORY_LABEL[category])}</span>
              <span className="text-caption text-ink-faint">{t(CATEGORY_MEANING[category])}</span>
            </div>
            <ul className="flex flex-col gap-1.5">
              {items.map((status, index) =>
                admin ? (
                  <EditableStatusRow
                    key={status.id}
                    status={status}
                    busy={busy}
                    first={index === 0}
                    last={index === items.length - 1}
                    only={items.length === 1}
                    onPatch={(patch) => list.edit((current) => patchStatus(current, status.id, patch))}
                    onMove={(by) => list.edit((current) => moveInCategory(current, status.id, by))}
                    onRemove={() => list.edit((current) => removeStatus(current, status.id))}
                  />
                ) : (
                  <li key={status.id} className="flex items-center gap-2" data-status={status.id}>
                    <span className="flex size-8 flex-none items-center justify-center">
                      <StatusDot status={status} />
                    </span>
                    <span className="text-body text-ink">{status.name}</span>
                  </li>
                ),
              )}
            </ul>
            {admin && (
              <Button
                size="inline"
                variant="bare"
                className="mt-2"
                disabled={busy || list.draft.length >= MAX_FRAME_STATUSES}
                onClick={() => add(category)}
              >
                <PlusIcon size="rail" />
                {t('workspace.statusesAdd')}
              </Button>
            )}
          </section>
        )
      })}
      {admin && (
        <div className="flex flex-wrap items-center gap-2.5 px-4 py-3 sm:px-[22px]">
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !list.dirty || !!error}
            onClick={() => save(list.draft)}
          >
            {t('common.save')}
          </Button>
          {list.dirty && (
            <Button size="sm" disabled={busy} onClick={list.discard}>
              {t('common.cancel')}
            </Button>
          )}
          {ws.frameStatusesCustom && !list.dirty && (
            <Button size="sm" disabled={busy} onClick={() => save(null)}>
              {t('workspace.statusesReset')}
            </Button>
          )}
          {error ? (
            <span className="text-caption text-accent-ink">{error}</span>
          ) : (
            <span className="text-caption text-ink-faint">{t('workspace.statusesRemoveHint')}</span>
          )}
        </div>
      )}
    </SettingsCard>
  )
}

/** One status as an admin edits it: colour, name, and its place in its category. */
function EditableStatusRow({
  status,
  busy,
  first,
  last,
  only,
  onPatch,
  onMove,
  onRemove,
}: {
  status: FrameStatus
  busy: boolean
  first: boolean
  last: boolean
  /** the only status of its category, which must keep one */
  only: boolean
  onPatch: (patch: Partial<Omit<FrameStatus, 'id'>>) => void
  onMove: (by: -1 | 1) => void
  onRemove: () => void
}) {
  const t = useT()
  return (
    <li className="flex items-center gap-2" data-status={status.id}>
      <StatusColorMenu status={status} disabled={busy} onPick={(color) => onPatch({ color })} />
      <Input
        variant="well"
        className="max-w-[320px]"
        value={status.name}
        maxLength={MAX_FRAME_STATUS_NAME}
        disabled={busy}
        aria-label={t('workspace.statusesName')}
        onChange={(event) => onPatch({ name: event.target.value })}
      />
      <span className="flex items-center">
        <IconButton
          size="sm"
          aria-label={t('workspace.statusesMoveUp', { name: status.name })}
          disabled={busy || first}
          onClick={() => onMove(-1)}
        >
          <ArrowUpIcon size="rail" />
        </IconButton>
        <IconButton
          size="sm"
          aria-label={t('workspace.statusesMoveDown', { name: status.name })}
          disabled={busy || last}
          onClick={() => onMove(1)}
        >
          <ArrowDownIcon size="rail" />
        </IconButton>
        <IconButton
          size="sm"
          variant="danger"
          aria-label={t('workspace.statusesRemove', { name: status.name })}
          disabled={busy || only}
          onClick={onRemove}
        >
          <TrashIcon size="rail" />
        </IconButton>
      </span>
    </li>
  )
}

/** The status's dot, opening a menu of the swatches it can wear. */
function StatusColorMenu({
  status,
  disabled,
  onPick,
}: {
  status: FrameStatus
  disabled: boolean
  onPick: (color: string) => void
}) {
  const t = useT()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Pressable
          disabled={disabled}
          className="flex size-8 flex-none items-center justify-center rounded-row hover:bg-paper-deep"
          aria-label={t('workspace.statusesColor', { name: status.name })}
        >
          <StatusDot status={status} />
        </Pressable>
      </DropdownMenuTrigger>
      <DropdownMenuContent width="sm" align="start">
        <div className="grid grid-cols-4 gap-1 p-1">
          {SWATCHES.map((color) => (
            <DropdownMenuItem
              key={color}
              className="justify-center"
              aria-label={color}
              disabled={disabled}
              onSelect={() => onPick(color)}
            >
              <StatusDot status={{ ...status, color }} />
            </DropdownMenuItem>
          ))}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
