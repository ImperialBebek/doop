import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  COMMUNITY_CATEGORIES,
  MAX_LISTING_DESCRIPTION,
  type ClientCanvas,
  type CommunityCategory,
} from '../../shared/types'
import { LINK_ACCESS_LEVELS, toLinkAccess, type CanvasRole, type LinkAccess } from '../../shared/canvasRole'
import { navigate } from '../lib/navigate'
import { api, errorMessage, paywalledWorkspace } from '../lib/api'
import { routeQuery, type Change } from '../lib/queries'
import { LoadFailed } from './LoadFailed'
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
   state; this component reports access changes back to it. */
export function ShareModal({
  canvas,
  section,
  onChange,
  onClose,
  onCopied,
}: {
  canvas: ShareableCanvas
  onChange: (patch: SharePatch) => void
  onClose: () => void
  onCopied: () => void
  section?: { name: string; url: string }
}) {
  const [linkSection, setLinkSection] = useState(true)
  const { data: session } = authClient.useSession()
  const meId = session?.user?.id
  const isOwner = !!canvas.ownerId && canvas.ownerId === meId
  const storedLinkAccess = toLinkAccess(canvas.linkAccess)
  const [email, setEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<CanvasRole>('edit')
  const [copyFailed, setCopyFailed] = useState(false)
  const t = useT()

  const people = useQuery(routeQuery('GET /api/canvases/:id/members', { id: canvas.id }))
  const workspaceList = useQuery(routeQuery('GET /api/workspaces'))
  const workspaces = workspaceList.data?.workspaces ?? []
  const workspace = workspaces.find((w) => w.id === canvas.workspaceId)
  /* filed in a folder: its access, not the whole workspace's, is who sees it. A guest of the canvas is not in its
     workspace, and may not read its folders */
  const folders = useQuery({
    ...routeQuery('GET /api/workspaces/:id/folders', { id: workspace?.id ?? '' }),
    enabled: !!workspace && !!canvas.folderId,
  })
  const inFolder = folders.data?.folders.find((folder) => folder.id === canvas.folderId)
  const accessSummary = useAccessSummary()

  /* the owner invites and sets roles; so do the workspace's admins on its canvases */
  const canInvite = isOwner || (!!workspace && workspace.role !== 'member')
  /* the workspace's admins keep its canvases to the team: no link, no gallery */
  const sharingOff = workspace?.linkSharing === 'off'
  const linkAccess = sharingOff ? 'none' : storedLinkAccess

  const change = useMutation({
    mutationFn: ({ write }: Change) => write(),
    onMutate: () => setCopyFailed(false),
  })
  const busy = change.isPending
  const walled = paywalledWorkspace(change.error)
  const error = copyFailed
    ? t('panels.shareCopyFailed')
    : change.error && !walled && errorMessage(change.error, change.variables.failed)

  const move = (workspaceId: string | null) =>
    change.mutate({
      failed: t('panels.shareMoveFailed'),
      write: async () => {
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
      },
    })

  function invite() {
    const clean = email.trim()
    if (!clean || busy) return
    change.mutate({
      failed: t('panels.shareInviteFailed'),
      write: async () => {
        const { userId } = await api.inviteMember(canvas.id, clean, inviteRole)
        const memberIds = canvas.memberIds ?? []
        if (!memberIds.includes(userId)) onChange({ memberIds: [...memberIds, userId] })
        setEmail('')
      },
    })
  }

  const remove = (userId: string) =>
    change.mutate({
      failed: t('panels.shareRemoveFailed'),
      write: async () => {
        await api.removeMember(canvas.id, userId)
        onChange({ memberIds: canvas.memberIds?.filter((id) => id !== userId) })
        if (userId !== meId || isOwner) return
        /* they left: the canvas may not be theirs to read any more */
        onClose()
        navigate('/')
      },
    })

  const setRole = (userId: string, role: CanvasRole) =>
    change.mutate({
      failed: t('panels.shareRoleFailed'),
      write: async () => void (await api.setMemberRole(canvas.id, userId, role)),
    })

  const setLink = (next: LinkAccess) =>
    change.mutate({
      failed: t('panels.shareAccessFailed'),
      write: async () => {
        await api.setLinkAccess(canvas.id, next)
        onChange({ linkAccess: next === 'none' ? undefined : next })
      },
    })

  async function copy() {
    setCopyFailed(false)
    try {
      await navigator.clipboard.writeText(section && linkSection ? section.url : `${location.origin}/c/${canvas.id}`)
      posthog.capture('canvas_link_shared')
      onCopied()
    } catch {
      setCopyFailed(true)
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
              <Button variant="primary" className="justify-center" disabled={busy || !email.trim()} onClick={invite}>
                {t('panels.shareInvite')}
              </Button>
            </div>
          </>
        )}
        <LoadFailed
          queries={[people, workspaceList, folders]}
          fallback={t('panels.shareLoadFailed')}
          className="mt-3"
        />
        {error && <p className="mx-[2px] mt-2 text-label text-accent-ink">{error}</p>}
        <div className="mt-[14px] mb-1 flex max-h-[40vh] flex-col gap-[2px] overflow-y-auto">
          {people.data?.map((person) => (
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
                        onPick={(role) => setRole(person.userId, role)}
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
          {people.isPending && <p className="text-label text-ink-faint">{t('common.loading')}</p>}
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
              onValueChange={(value) => move(value === PERSONAL_WORKSPACE ? null : value)}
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
                onValueChange={(value) => setLink(toLinkAccess(value))}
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
        {section && (
          <div className="mt-3">
            <label className="flex cursor-pointer items-center gap-2 text-body font-medium">
              <Checkbox checked={linkSection} onChange={(e) => setLinkSection(e.target.checked)} />
              <span className="truncate">{t('panels.shareSection', { name: section.name })}</span>
            </label>
            <p className="mt-1 pl-[26px] text-label text-ink-soft">{t('panels.shareSectionAccess')}</p>
          </div>
        )}
        {sharingOff && (
          <p className="mx-[2px] mt-2 text-label text-ink-faint">
            {t('panels.shareLinkSharingOff', { name: workspace.name })}
          </p>
        )}
        {isOwner && !sharingOff && (
          <CommunityListing canvas={canvas} busy={busy} change={change.mutate} onChange={onChange} />
        )}
        {walled && <UpgradeModal workspaceId={walled} reason={t('panels.shareUpgradeReason')} onClose={change.reset} />}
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
  change,
  onChange,
}: {
  canvas: ShareableCanvas
  busy: boolean
  change: (change: Change) => void
  onChange: (patch: SharePatch) => void
}) {
  const published = canvas.publishedAt !== undefined
  const [description, setDescription] = useState(canvas.description ?? '')
  const [category, setCategory] = useState<CommunityCategory>(canvas.category ?? 'website')
  const dirty = published && (description.trim() !== (canvas.description ?? '') || category !== canvas.category)
  const t = useT()

  const save = (next: boolean) =>
    change({
      failed: t('panels.sharePublishFailed'),
      write: async () => {
        if (next) {
          const listing = await api.publishCanvas(canvas.id, { description: description.trim(), category })
          if (!published) posthog.capture('canvas_published')
          onChange(listing)
        } else {
          await api.unpublishCanvas(canvas.id)
          posthog.capture('canvas_unpublished')
          onChange({ publishedAt: undefined, description: undefined, category: undefined })
        }
      },
    })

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
