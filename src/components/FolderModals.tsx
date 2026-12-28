import { useEffect, useState } from 'react'
import type { WorkspaceMember, WorkspaceSummary } from '../../shared/types'
import type { FolderAccess, FolderDetail, FolderRole, FolderSummary, UserGroup } from '../../shared/folders'
import { api, errorMessage } from '../lib/api'
import { posthog } from '../lib/posthog'
import { useT, type MessageKey, type PlainMessageKey } from '../lib/i18n'
import { Avatar } from './ui/avatar'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { BuildingIcon, GroupIcon, XIcon } from './ui/icons'
import { Input } from './ui/input'
import { PersonRow } from './ui/list'
import { Modal, ModalActions, ModalLede, ModalTitle } from './ui/modal'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from './ui/select'

/**
 * The folder dialogs Home opens: naming a folder (new or renamed), moving a
 * canvas into one, and who sees a top-level folder. Spec:
 * .context/specs/folders-and-groups.md
 */

/** The top-level choice in a folder picker: Radix Select keeps '' for "nothing chosen". */
const TOP_LEVEL = '__top__'

const ACCESS_LABEL: Record<FolderAccess, PlainMessageKey> = {
  none: 'folders.accessNone',
  view: 'folders.accessView',
  comment: 'folders.accessComment',
  edit: 'folders.accessEdit',
}

const ROLE_LABEL: Record<FolderRole, PlainMessageKey> = {
  view: 'folders.accessView',
  comment: 'folders.accessComment',
  edit: 'folders.accessEdit',
  approve: 'folders.accessApprove',
}

const ACCESS_SUMMARY = {
  none: 'folders.summaryNone',
  view: 'folders.summaryView',
  comment: 'folders.summaryComment',
  edit: 'folders.summaryEdit',
} as const satisfies Record<FolderAccess, MessageKey>

const ACCESS_ORDER: readonly FolderAccess[] = ['none', 'view', 'comment', 'edit']
const ROLE_ORDER: readonly FolderRole[] = ['view', 'comment', 'edit', 'approve']

/** One line on what a folder's access gives the rest of its workspace. */
export function useAccessSummary() {
  const t = useT()
  return (access: FolderAccess, workspace: string) =>
    access === 'none' ? t(ACCESS_SUMMARY.none) : t(ACCESS_SUMMARY[access], { workspace })
}

/** The folders from the top level down to this one. */
export function folderPath(folders: readonly FolderSummary[], id: string | undefined): FolderSummary[] {
  const path: FolderSummary[] = []
  for (let folder = folders.find((f) => f.id === id); folder && path.length < 12;) {
    path.unshift(folder)
    const parent = folder.parentId
    folder = parent ? folders.find((f) => f.id === parent) : undefined
  }
  return path
}

/** Folders in tree order (each followed by what is in it), with how deep each sits. */
function inTreeOrder(folders: readonly FolderSummary[]): { folder: FolderSummary; depth: number }[] {
  const ordered: { folder: FolderSummary; depth: number }[] = []
  const visit = (parentId: string | undefined, depth: number) => {
    for (const folder of folders.filter((f) => f.parentId === parentId)) {
      ordered.push({ folder, depth })
      visit(folder.id, depth + 1)
    }
  }
  visit(undefined, 0)
  return ordered
}

/* ---- name: new folder, or rename ---- */

export function FolderNameModal({
  workspaceId,
  parent,
  folder,
  onClose,
  onSaved,
}: {
  workspaceId: string
  /** a new folder goes in here; unset for a top-level folder */
  parent?: FolderSummary
  /** set to rename this folder instead of making one */
  folder?: FolderSummary
  onClose: () => void
  onSaved: (folder: FolderSummary) => void
}) {
  const t = useT()
  const [name, setName] = useState(folder?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save() {
    const clean = name.trim()
    if (!clean || busy || clean === folder?.name) return
    setBusy(true)
    setError(null)
    try {
      const saved = folder
        ? await api.updateFolder(workspaceId, folder.id, { name: clean })
        : await api.createFolder(workspaceId, clean, parent?.id)
      if (!folder) posthog.capture('folder_created', { nested: !!parent })
      onSaved(saved)
    } catch (caught) {
      setError(errorMessage(caught, t(folder ? 'folders.renameFailed' : 'folders.createFailed')))
      setBusy(false)
    }
  }

  return (
    <Modal size="sm" onClose={onClose}>
      <>
        <ModalTitle>{folder ? t('folders.renameTitle') : t('folders.newFolderTitle')}</ModalTitle>
        {!folder && (
          <ModalLede>
            {parent ? t('folders.newSubfolderLede', { name: parent.name }) : t('folders.newFolderLede')}
          </ModalLede>
        )}
        <Input
          variant="well"
          className="mt-5"
          autoFocus
          placeholder={t('folders.folderNamePlaceholder')}
          value={name}
          maxLength={80}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => event.key === 'Enter' && void save()}
          aria-label={t('folders.folderNameAria')}
        />
        {error && <p className="mt-2 text-label text-accent-ink">{error}</p>}
        <ModalActions>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            {folder ? t('common.save') : t('folders.create')}
          </Button>
        </ModalActions>
      </>
    </Modal>
  )
}

/* ---- move a canvas into a folder ---- */

export function MoveToFolderModal({
  canvas,
  workspace,
  onClose,
  onMoved,
}: {
  canvas: { id: string; name: string; folderId?: string }
  workspace: WorkspaceSummary
  onClose: () => void
  onMoved: (folder: FolderSummary | null) => void
}) {
  const t = useT()
  const [target, setTarget] = useState(canvas.folderId ?? TOP_LEVEL)
  const [folders, setFolders] = useState<FolderSummary[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    api
      .listFolders(workspace.id)
      .then((res) => active && setFolders(res.folders))
      .catch((caught: unknown) => active && setError(errorMessage(caught, t('folders.moveFailed'))))
    return () => {
      active = false
    }
  }, [workspace.id, t])

  /* only where they may add canvases, and where it already is */
  const choices = inTreeOrder(folders).filter(
    ({ folder }) => folder.role === 'edit' || folder.role === 'approve' || folder.id === canvas.folderId,
  )

  async function move() {
    if (busy) return
    const folderId = target === TOP_LEVEL ? null : target
    if (folderId === (canvas.folderId ?? null)) return onClose()
    setBusy(true)
    setError(null)
    try {
      await api.moveCanvasToFolder(canvas.id, folderId)
      posthog.capture('canvas_moved_to_folder', { top: !folderId })
      onMoved(folders.find((f) => f.id === folderId) ?? null)
    } catch (caught) {
      setError(errorMessage(caught, t('folders.moveFailed')))
      setBusy(false)
    }
  }

  return (
    <Modal size="sm" onClose={onClose}>
      <>
        <ModalTitle>{t('folders.moveTitle', { name: canvas.name })}</ModalTitle>
        <ModalLede>{t('folders.moveLede')}</ModalLede>
        <Select value={target} disabled={busy} onValueChange={setTarget}>
          <SelectTrigger className="mt-5 w-full" aria-label={t('folders.destinationAria')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={TOP_LEVEL}>{t('folders.topLevel', { workspace: workspace.name })}</SelectItem>
            {choices.map(({ folder, depth }) => (
              <SelectItem key={folder.id} value={folder.id}>
                <span style={{ paddingLeft: depth * 14 }}>{folder.name}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {error && <p className="mt-2 text-label text-accent-ink">{error}</p>}
        <ModalActions>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void move()}>
            {t('folders.move')}
          </Button>
        </ModalActions>
      </>
    </Modal>
  )
}

/* ---- who sees a folder ---- */

/** A pick in the add picker: `user:<id>` or `group:<id>`. */
type PrincipalKey = `${'user' | 'group'}:${string}`

function splitKey(key: PrincipalKey): { principalType: 'user' | 'group'; principalId: string } {
  const at = key.indexOf(':')
  return { principalType: key.slice(0, at) as 'user' | 'group', principalId: key.slice(at + 1) }
}

export function FolderShareModal({
  workspace,
  folder,
  parent,
  onClose,
  onChanged,
}: {
  workspace: WorkspaceSummary
  folder: FolderSummary
  /** a subfolder's top-level folder, whose sharing it follows */
  parent?: FolderSummary
  onClose: () => void
  onChanged: () => void
}) {
  const t = useT()
  const admin = workspace.role !== 'member'
  const root = parent ?? folder
  const editable = admin && !folder.parentId
  const [detail, setDetail] = useState<FolderDetail | null>(null)
  const [members, setMembers] = useState<WorkspaceMember[]>([])
  const [groups, setGroups] = useState<UserGroup[]>([])
  const [pick, setPick] = useState<PrincipalKey | ''>('')
  const [pickRole, setPickRole] = useState<FolderRole>('edit')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    api
      .getFolder(workspace.id, root.id)
      .then((found) => active && setDetail(found))
      .catch((caught: unknown) => active && setError(errorMessage(caught, t('folders.grantFailed'))))
    if (admin) {
      api
        .getWorkspace(workspace.id)
        .then((ws) => active && setMembers(ws.members))
        .catch(() => {})
      api
        .listGroups(workspace.id)
        .then((res) => active && setGroups(res.groups))
        .catch(() => {})
    }
    return () => {
      active = false
    }
  }, [workspace.id, root.id, admin, t])

  async function run(work: () => Promise<FolderDetail>) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      setDetail(await work())
      onChanged()
    } catch (caught) {
      setError(errorMessage(caught, t('folders.grantFailed')))
    } finally {
      setBusy(false)
    }
  }

  const setAccess = (access: FolderAccess) => run(() => api.updateFolder(workspace.id, root.id, { access }))
  const setRole = (principal: ReturnType<typeof splitKey>, role: FolderRole | null) =>
    run(() => api.setFolderGrant(workspace.id, root.id, { ...principal, role }))

  async function add() {
    if (!pick) return
    await setRole(splitKey(pick), pickRole)
    setPick('')
  }

  const granted = new Set((detail?.grants ?? []).map((g) => `${g.principalType}:${g.principalId}`))
  const pickableGroups = groups.filter((g) => !granted.has(`group:${g.id}`))
  const pickablePeople = members.filter((m) => !granted.has(`user:${m.userId}`))
  const access = detail?.access ?? root.access

  return (
    <Modal size="md" onClose={onClose}>
      <>
        <ModalTitle className="min-w-0">{t('folders.shareTitle', { name: folder.name })}</ModalTitle>
        {folder.parentId && parent && <ModalLede>{t('folders.subfolderNote', { parent: parent.name })}</ModalLede>}
        {editable && (pickableGroups.length > 0 || pickablePeople.length > 0) && (
          <div className="mt-4 flex flex-col items-stretch gap-2 sm:flex-row">
            <Select value={pick} disabled={busy} onValueChange={(value) => setPick(value as PrincipalKey)}>
              <SelectTrigger className="min-w-0 flex-1" aria-label={t('folders.addAria')}>
                <SelectValue placeholder={t('folders.addPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {pickableGroups.length > 0 && (
                  <SelectGroup>
                    {pickableGroups.map((g) => (
                      <SelectItem key={g.id} value={`group:${g.id}`}>
                        <span className="flex items-center gap-2">
                          <GroupIcon size="rail" className="text-ink-soft" aria-hidden />
                          {g.name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
                {pickableGroups.length > 0 && pickablePeople.length > 0 && <SelectSeparator />}
                <SelectGroup>
                  {pickablePeople.map((m) => (
                    <SelectItem key={m.userId} value={`user:${m.userId}`}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <RolePicker
              value={pickRole}
              size="md"
              disabled={busy}
              label={t('panels.shareInviteRoleAria')}
              onPick={setPickRole}
            />
            <Button variant="primary" className="justify-center" disabled={busy || !pick} onClick={() => void add()}>
              {t('folders.add')}
            </Button>
          </div>
        )}
        {error && <p className="mx-[2px] mt-2 text-label text-accent-ink">{error}</p>}
        <div className="mt-[14px] mb-1 flex max-h-[44vh] flex-col gap-[2px] overflow-y-auto">
          <PersonRow
            className="px-[2px] py-1.5"
            avatar={
              <span className="grid size-7 flex-none place-items-center rounded-full bg-paper-deep text-ink-soft">
                <BuildingIcon width={14} height={14} aria-hidden />
              </span>
            }
            name={t('folders.everyoneIn', { name: workspace.name })}
            detail={t('folders.everyoneDetail', { count: workspace.memberCount })}
            trailing={
              editable ? (
                <>
                  <Select value={access} disabled={busy} onValueChange={(next) => void setAccess(next as FolderAccess)}>
                    <SelectTrigger size="sm" className="w-[140px]" aria-label={t('folders.accessAria')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ACCESS_ORDER.map((level) => (
                        <SelectItem key={level} value={level}>
                          {t(ACCESS_LABEL[level])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {/* where a shared row has its ✕, so the role menus line up */}
                  <span className="size-6 flex-none" aria-hidden />
                </>
              ) : (
                <span className="text-label text-ink-faint">{t(ACCESS_LABEL[access])}</span>
              )
            }
          />
          {(detail?.grants ?? []).map((grant) => (
            <PersonRow
              key={`${grant.principalType}:${grant.principalId}`}
              className="px-[2px] py-1.5"
              avatar={
                grant.principalType === 'group' ? (
                  <span className="grid size-7 flex-none place-items-center rounded-full bg-paper-deep text-ink-soft">
                    <GroupIcon width={14} height={14} aria-hidden />
                  </span>
                ) : (
                  <Avatar name={grant.name} image={grant.image} size={28} />
                )
              }
              name={grant.name}
              detail={
                grant.principalType === 'group'
                  ? t('folders.groupDetail', { count: grant.memberCount ?? 0 })
                  : grant.email
              }
              trailing={
                editable ? (
                  <>
                    <RolePicker
                      value={grant.role}
                      disabled={busy}
                      label={t('folders.roleAria', { name: grant.name })}
                      onPick={(role) => void setRole(grant, role)}
                    />
                    <IconButton
                      variant="danger"
                      size="sm"
                      aria-label={t('folders.remove', { name: grant.name })}
                      disabled={busy}
                      onClick={() => void setRole(grant, null)}
                    >
                      <XIcon width={14} height={14} />
                    </IconButton>
                  </>
                ) : (
                  <span className="text-label text-ink-faint">{t(ROLE_LABEL[grant.role])}</span>
                )
              }
            />
          ))}
          {detail === null && !error && <p className="text-label text-ink-faint">{t('common.loading')}</p>}
        </div>
        <p className="mt-3 text-caption text-ink-faint">{admin ? t('folders.adminsNote') : t('folders.membersNote')}</p>
      </>
    </Modal>
  )
}

function RolePicker({
  value,
  disabled,
  label,
  size = 'sm',
  onPick,
}: {
  value: FolderRole
  disabled: boolean
  label: string
  /** `md` beside the add row's person picker, `sm` on a person's row */
  size?: 'sm' | 'md'
  onPick: (role: FolderRole) => void
}) {
  const t = useT()
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => onPick(next as FolderRole)}>
      <SelectTrigger size={size} className="w-[140px]" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ROLE_ORDER.map((role) => (
          <SelectItem key={role} value={role}>
            {t(ROLE_LABEL[role])}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
