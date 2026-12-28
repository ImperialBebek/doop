import { useEffect, useState } from 'react'
import {
  COMMUNITY_CATEGORIES,
  MAX_LISTING_DESCRIPTION,
  type ClientCanvas,
  type CommunityCategory,
} from '../../shared/types'
import { LINK_ACCESS_LEVELS, toLinkAccess, type CanvasRole, type LinkAccess } from '../../shared/canvasRole'
import type { FolderSummary } from '../../shared/folders'
import { navigate } from '../lib/navigate'
import type { WorkspaceSummary } from '../../shared/types'
import type { CanvasMember } from '../../shared/api/members'
import { api, ApiError, paywalledWorkspace } from '../lib/api'
import { PERSONAL_WORKSPACE, UpgradeModal } from './WorkspaceModals'
import { authClient } from '../lib/auth'
import { posthog } from '../lib/posthog'
import { Avatar } from './ui/avatar'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { IconButton } from './ui/icon-button'
import { BuildingIcon, CopyIcon, FolderIcon, XIcon } from './ui/icons'
import { useAccessSummary } from './FolderModals'
import { Input } from './ui/input'
import { PersonRow } from './ui/list'
import { Modal, ModalTitle } from './ui/modal'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Textarea } from './ui/textarea'
import { ToggleChipGroup, ToggleChipItem } from './ui/toggle-chip'
import { useT, type PlainMessageKey } from '@/lib/i18n'

type ShareableCanvas = Pick<
  ClientCanvas,
  | 'id'
  | 'name'
  | 'ownerId'
  | 'linkAccess'
  | 'memberIds'
  | 'workspaceId'
  | 'folderId'
  | 'publishedAt'
  | 'description'
  | 'category'
>
type SharePatch = Partial<
  Pick<ShareableCanvas, 'linkAccess' | 'memberIds' | 'workspaceId' | 'publishedAt' | 'description' | 'category'>
>

/* What each share-link level grants, as the picker and the read-out say it. */
const LINK_ACCESS_LABELS: Record<LinkAccess, PlainMessageKey> = {
  none: 'panels.shareAccessNone',
  view: 'panels.shareAccessView',
  comment: 'panels.shareAccessComment',
  edit: 'panels.shareAccessEdit',
}

const LINK_ACCESS_SUMMARY: Record<LinkAccess, PlainMessageKey> = {
  none: 'panels.shareSummaryNone',
  view: 'panels.shareSummaryView',
  comment: 'panels.shareSummaryComment',
  edit: 'panels.shareSummaryEdit',
}

/* the gallery shelves; the ids are what the server stores */
const CATEGORY_LABELS: Record<CommunityCategory, PlainMessageKey> = {
  website: 'panels.shareCategoryWebsite',
  app: 'panels.shareCategoryApp',
  dashboard: 'panels.shareCategoryDashboard',
  mobile: 'panels.shareCategoryMobile',
  marketing: 'panels.shareCategoryMarketing',
  other: 'panels.shareCategoryOther',
}

/* What one invited person may do, as their picker says it. */
const INVITE_ROLE_LABELS: Record<CanvasRole, PlainMessageKey> = {
  view: 'panels.shareCanView',
  comment: 'panels.shareCanComment',
  edit: 'panels.shareCanEdit',
}

const INVITE_ROLE_ORDER: readonly CanvasRole[] = ['view', 'comment', 'edit']

/* One sharing surface for the canvas and dashboard. The caller owns canvas
   state; this component reports optimistic access changes back to it. */
export function ShareModal({
  canvas,
  onChange,
  onClose,
  onCopied,
}: {
  canvas: ShareableCanvas
  onChange: (patch: SharePatch) => void
  onClose: () => void
  onCopied: () => void
}) {
  const { data: session } = authClient.useSession()
  const meId = session?.user?.id
  const isOwner = !!canvas.ownerId && canvas.ownerId === meId
  const storedLinkAccess = toLinkAccess(canvas.linkAccess)
  const [people, setPeople] = useState<CanvasMember[] | null>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([])
  const [upgrade, setUpgrade] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<CanvasRole>('edit')
  const [folder, setFolder] = useState<FolderSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const t = useT()

  useEffect(() => {
    let active = true
    api
      .listMembers(canvas.id)
      .then((members) => active && setPeople(members))
      .catch(() => active && setPeople([]))
    api
      .listWorkspaces()
      .then((res) => active && setWorkspaces(res.workspaces))
      .catch(() => {})
    return () => {
      active = false
    }
  }, [canvas.id])

  /* filed in a folder: its access, not the whole workspace's, is who sees it */
  const { workspaceId: canvasWorkspace, folderId: canvasFolder } = canvas
  useEffect(() => {
    if (!canvasWorkspace || !canvasFolder) return
    let active = true
    api
      .listFolders(canvasWorkspace)
      .then((res) => active && setFolder(res.folders.find((f) => f.id === canvasFolder) ?? null))
      .catch(() => {})
    return () => {
      active = false
    }
  }, [canvasWorkspace, canvasFolder])
  const accessSummary = useAccessSummary()

  const workspace = canvas.workspaceId ? workspaces.find((w) => w.id === canvas.workspaceId) : undefined
  /* the owner invites and sets roles; so do the workspace's admins on its canvases */
  const canInvite = isOwner || (!!workspace && workspace.role !== 'member')
  const inFolder = canvas.folderId ? folder : null
  /* the workspace's admins keep its canvases to the team: no link, no gallery */
  const sharingOff = workspace?.linkSharing === 'off'
  const linkAccess = sharingOff ? 'none' : storedLinkAccess

  async function move(target: string) {
    if (busy) return
    const workspaceId = target || null
    setBusy(true)
    setError(null)
    try {
      await api.moveCanvas(canvas.id, workspaceId)
      posthog.capture('canvas_moved', { into: !!workspaceId })
      /* filed where sharing is off, the server made it private on the way in */
      const closes = workspaces.find((w) => w.id === workspaceId)?.linkSharing === 'off'
      onChange({
        workspaceId: workspaceId ?? undefined,
        ...(closes
          ? { linkAccess: undefined, publishedAt: undefined, description: undefined, category: undefined }
          : {}),
      })
    } catch (caught) {
      const walled = paywalledWorkspace(caught)
      if (walled) setUpgrade(walled)
      else
        setError(
          caught instanceof ApiError
            ? String(caught.body.error ?? t('panels.shareMoveFailed'))
            : t('panels.shareMoveFailed'),
        )
    } finally {
      setBusy(false)
    }
  }

  async function invite() {
    const clean = email.trim()
    if (!clean || busy || people === null) return
    setBusy(true)
    setError(null)
    try {
      const member = await api.inviteMember(canvas.id, clean, inviteRole)
      setPeople((current) =>
        current?.some((person) => person.userId === member.userId)
          ? current.map((person) => (person.userId === member.userId ? member : person))
          : [...(current ?? []), member],
      )
      if (!canvas.memberIds?.includes(member.userId)) {
        onChange({ memberIds: [...(canvas.memberIds ?? []), member.userId] })
      }
      setEmail('')
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? String(caught.body.error ?? t('panels.shareInviteFailed'))
          : t('panels.shareInviteFailed'),
      )
    }
    setBusy(false)
  }

  async function remove(userId: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.removeMember(canvas.id, userId)
      setPeople((current) => current?.filter((person) => person.userId !== userId) ?? null)
      onChange({ memberIds: canvas.memberIds?.filter((id) => id !== userId) })
      if (userId === meId && !isOwner) navigate('/')
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? String(caught.body.error ?? t('panels.shareRemoveFailed'))
          : t('panels.shareRemoveFailed'),
      )
    } finally {
      setBusy(false)
    }
  }

  async function setRole(userId: string, role: CanvasRole) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.setMemberRole(canvas.id, userId, role)
      setPeople(
        (current) => current?.map((person) => (person.userId === userId ? { ...person, role } : person)) ?? null,
      )
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? String(caught.body.error ?? t('panels.shareRoleFailed'))
          : t('panels.shareRoleFailed'),
      )
    } finally {
      setBusy(false)
    }
  }

  async function setLink(next: LinkAccess) {
    if (busy || next === linkAccess) return
    setBusy(true)
    setError(null)
    try {
      await api.setLinkAccess(canvas.id, next)
      onChange({ linkAccess: next === 'none' ? undefined : next })
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? String(caught.body.error ?? t('panels.shareAccessFailed'))
          : t('panels.shareAccessFailed'),
      )
    } finally {
      setBusy(false)
    }
  }

  async function copy() {
    setError(null)
    try {
      await navigator.clipboard.writeText(`${location.origin}/c/${canvas.id}`)
      posthog.capture('canvas_link_shared')
      onCopied()
    } catch {
      setError(t('panels.shareCopyFailed'))
    }
  }

  return (
    <Modal size="sm" onClose={onClose}>
      <>
        <ModalTitle className="min-w-0">{t('panels.shareTitle', { name: canvas.name })}</ModalTitle>
        {canInvite && (
          <>
            <div className="mt-4 flex flex-col items-stretch gap-2 sm:flex-row">
              <Input
                variant="well"
                className="flex-1"
                autoFocus
                placeholder={t('panels.shareInvitePlaceholder')}
                value={email}
                disabled={busy}
                onChange={(event) => setEmail(event.target.value)}
                onKeyDown={(event) => event.key === 'Enter' && invite()}
              />
              <RolePicker
                value={inviteRole}
                disabled={busy}
                label={t('panels.shareInviteRoleAria')}
                onPick={setInviteRole}
              />
              <Button
                variant="primary"
                className="justify-center"
                disabled={busy || people === null || !email.trim()}
                onClick={invite}
              >
                {t('panels.shareInvite')}
              </Button>
            </div>
          </>
        )}
        {error && <p className="mx-[2px] mt-2 text-label text-accent-ink">{error}</p>}
        <div className="mt-[14px] mb-1 flex max-h-[40vh] flex-col gap-[2px] overflow-y-auto">
          {(people ?? []).map((person) => (
            <PersonRow
              key={person.userId}
              className="px-[2px] py-1.5"
              avatar={<Avatar name={person.name} image={person.image} size={28} />}
              name={person.userId === meId ? t('panels.shareYou', { name: person.name }) : person.name}
              detail={person.email}
              trailing={
                person.owner ? (
                  <span className="text-label text-ink-faint">{t('panels.shareOwner')}</span>
                ) : (
                  <>
                    {canInvite ? (
                      <RolePicker
                        value={person.role ?? 'edit'}
                        disabled={busy}
                        label={t('panels.shareRoleAria', { name: person.name })}
                        onPick={(role) => void setRole(person.userId, role)}
                      />
                    ) : (
                      <span className="text-label text-ink-faint">{t(INVITE_ROLE_LABELS[person.role ?? 'edit'])}</span>
                    )}
                    {(canInvite || person.userId === meId) && (
                      <IconButton
                        variant="danger"
                        size="sm"
                        aria-label={
                          person.userId === meId
                            ? t('panels.shareLeave')
                            : t('panels.shareRemove', { name: person.name })
                        }
                        disabled={busy}
                        onClick={() => remove(person.userId)}
                      >
                        <XIcon width={14} height={14} />
                      </IconButton>
                    )}
                  </>
                )
              }
            />
          ))}
          {people === null && <p className="text-label text-ink-faint">{t('common.loading')}</p>}
          {inFolder && workspace && (
            <PersonRow
              className="px-[2px] py-1.5"
              avatar={
                <span className="grid size-7 flex-none place-items-center rounded-full bg-paper-deep text-ink-soft">
                  <FolderIcon width={14} height={14} aria-hidden />
                </span>
              }
              name={t('panels.shareInFolder', { folder: inFolder.name })}
              detail={accessSummary(inFolder.access, workspace.name)}
            />
          )}
          {canvas.workspaceId && !canvas.folderId && (
            <PersonRow
              className="px-[2px] py-1.5"
              avatar={
                <span className="grid size-7 flex-none place-items-center rounded-full bg-paper-deep text-ink-soft">
                  <BuildingIcon width={14} height={14} aria-hidden />
                </span>
              }
              name={
                workspace ? t('panels.shareEveryoneIn', { name: workspace.name }) : t('panels.shareEveryoneInWorkspace')
              }
              detail={
                workspace
                  ? t('panels.sharePeople', { count: workspace.memberCount })
                  : t('panels.shareWorkspaceMembers')
              }
              trailing={<span className="text-label text-ink-faint">{t('panels.shareCanEdit')}</span>}
            />
          )}
        </div>
        {/* filing: a workspace canvas is open to the whole team, so the
            choice sits with the access controls rather than in a menu */}
        {isOwner && workspaces.length > 0 && (
          <div className="mt-2.5 flex flex-col gap-2 border-t border-line-soft pt-3.5 sm:flex-row sm:items-center">
            <span className="text-body font-medium text-ink">{t('panels.shareWorkspace')}</span>
            <Select
              value={canvas.workspaceId ?? PERSONAL_WORKSPACE}
              disabled={busy}
              onValueChange={(value) => void move(value === PERSONAL_WORKSPACE ? '' : value)}
            >
              <SelectTrigger className="sm:ml-auto sm:w-[240px]" aria-label={t('panels.shareWorkspaceAria')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={PERSONAL_WORKSPACE}>{t('panels.sharePersonal')}</SelectItem>
                {workspaces.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name}
                    {w.active ? '' : ` ${t('panels.shareNeedsPlan')}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="mt-2.5 flex flex-col items-stretch justify-between gap-2.5 border-t border-line-soft pt-3.5 sm:flex-row sm:items-center">
          {isOwner ? (
            <div className="flex items-center gap-2">
              <span className="text-body font-medium text-ink">{t('panels.shareAnyoneCan')}</span>
              <Select
                value={linkAccess}
                disabled={busy || sharingOff}
                onValueChange={(value) => void setLink(toLinkAccess(value))}
              >
                <SelectTrigger
                  size="sm"
                  className="w-[132px]"
                  aria-label={t('panels.shareLinkAria')}
                  title={t('panels.shareLinkTitle')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LINK_ACCESS_LEVELS.map((level) => (
                    <SelectItem key={level} value={level}>
                      {t(LINK_ACCESS_LABELS[level])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <span className="text-label text-ink-faint">{t(LINK_ACCESS_SUMMARY[linkAccess])}</span>
          )}
          <Button className="justify-center gap-2" onClick={copy}>
            <CopyIcon className="size-3.5" />
            {t('panels.shareCopyLink')}
          </Button>
        </div>
        {sharingOff && (
          <p className="mx-[2px] mt-2 text-label text-ink-faint">
            {t('panels.shareLinkSharingOff', { name: workspace.name })}
          </p>
        )}
        {isOwner && !sharingOff && (
          <CommunityListing canvas={canvas} busy={busy} setBusy={setBusy} setError={setError} onChange={onChange} />
        )}
        {upgrade && (
          <UpgradeModal
            workspaceId={upgrade}
            reason={t('panels.shareUpgradeReason')}
            onClose={() => setUpgrade(null)}
          />
        )}
      </>
    </Modal>
  )
}

/* The gallery is opt-in and owner-only. Listing hands out previews and
   copies, never access — so it sits apart from the access controls above,
   with its own switch and its own blurb. */
function CommunityListing({
  canvas,
  busy,
  setBusy,
  setError,
  onChange,
}: {
  canvas: ShareableCanvas
  busy: boolean
  setBusy: (busy: boolean) => void
  setError: (error: string | null) => void
  onChange: (patch: SharePatch) => void
}) {
  const published = canvas.publishedAt !== undefined
  const [description, setDescription] = useState(canvas.description ?? '')
  const [category, setCategory] = useState<CommunityCategory>(canvas.category ?? 'website')
  const dirty = published && (description.trim() !== (canvas.description ?? '') || category !== canvas.category)
  const t = useT()

  async function save(next: boolean) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (next) {
        const listing = await api.publishCanvas(canvas.id, { description: description.trim(), category })
        if (!published) posthog.capture('canvas_published')
        onChange(listing)
      } else {
        await api.unpublishCanvas(canvas.id)
        posthog.capture('canvas_unpublished')
        onChange({ publishedAt: undefined, description: undefined, category: undefined })
      }
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? String(caught.body.error ?? t('panels.sharePublishFailed'))
          : t('panels.sharePublishFailed'),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3.5 border-t border-line-soft pt-3.5">
      <label
        className="flex cursor-pointer items-center gap-2 text-body font-medium text-ink"
        title={t('panels.shareGalleryTitle')}
      >
        <Checkbox checked={published} disabled={busy} onChange={(event) => save(event.target.checked)} />
        {t('panels.shareGallery')}
      </label>
      <p className="mt-1 pl-[26px] text-label leading-snug text-ink-faint">{t('panels.shareGalleryBlurb')}</p>
      {published && (
        <div className="mt-3 flex flex-col gap-2.5 pl-[26px]">
          <Textarea
            rows={2}
            maxLength={MAX_LISTING_DESCRIPTION}
            variant="well"
            placeholder={t('panels.shareDescriptionPlaceholder')}
            value={description}
            disabled={busy}
            onChange={(event) => setDescription(event.target.value)}
          />
          <ToggleChipGroup
            aria-label={t('panels.shareShelf')}
            className="gap-1.5"
            value={category}
            onValueChange={(next) => setCategory(next as CommunityCategory)}
          >
            {COMMUNITY_CATEGORIES.map((value) => (
              <ToggleChipItem key={value} value={value} size="sm" disabled={busy}>
                {t(CATEGORY_LABELS[value])}
              </ToggleChipItem>
            ))}
          </ToggleChipGroup>
          {dirty && (
            <Button size="sm" className="self-start" disabled={busy} onClick={() => save(true)}>
              {t('panels.shareUpdateListing')}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function RolePicker({
  value,
  disabled,
  label,
  onPick,
}: {
  value: CanvasRole
  disabled: boolean
  label: string
  onPick: (role: CanvasRole) => void
}) {
  const t = useT()
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => onPick(next as CanvasRole)}>
      <SelectTrigger size="sm" className="w-[130px] flex-none" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {INVITE_ROLE_ORDER.map((role) => (
          <SelectItem key={role} value={role}>
            {t(INVITE_ROLE_LABELS[role])}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
